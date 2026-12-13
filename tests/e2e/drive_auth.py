# E2E test for Google Drive reconnect handling (issue #1).
# Usage: python3 -I tests/e2e/drive_auth.py <repoRoot>
# Serves <repoRoot> on a free local port and runs headless Chrome with all external hosts
# blocked. Google Identity Services is replaced by a recording mock (add_init_script) and the
# Drive REST endpoints by fakes (page.route). All tokens, IDs and emails are fake values.
# Prints "E2E PASS" and exits 0 on success.
import sys, os, re, json, base64, threading, http.server, functools, socketserver, time, subprocess
from urllib.parse import urlparse, parse_qs, urlencode
from playwright.sync_api import sync_playwright

root = sys.argv[1]


class QuietHandler(http.server.SimpleHTTPRequestHandler):
    def log_message(self, *args):
        pass


Handler = functools.partial(QuietHandler, directory=root)
srv = socketserver.TCPServer(('127.0.0.1', 0), Handler)
port = srv.server_address[1]
threading.Thread(target=srv.serve_forever, daemon=True).start()
base = f'http://127.0.0.1:{port}'
CHROME = '/usr/bin/google-chrome'

TOKEN_KEY = 'plattenregal_gdrive_token'
SETTINGS_KEY = 'plattenregal_settings_v1'
CATALOG_KEY = 'plattenregal_catalog_v2'
HINT = 'user@example.com'
REMOTE_MODIFIED = '2026-12-01T10:00:00.000Z'
REMOTE_CATALOG = {
    'schemaVersion': 2,
    'updatedAt': '2026-12-01T10:00:00.000Z',
    'revision': 3,
    'items': [
        {'id': 'r1', 'artist': 'Remote Artist', 'title': 'Remote One', 'format': 'Vinyl'},
        {'id': 'r2', 'artist': 'Remote Artist', 'title': 'Remote Two', 'format': 'CD'},
    ],
}
# Auto-sync is off in the default fixture: since issue #2 a valid token with auto-sync on syncs
# at startup, which would run before the auth path under test. AUTO_SYNC opts in.
CONNECTED_SETTINGS = {
    'googleClientId': 'test-client.example',
    'autoSync': False,
    'driveFileId': 'file-1',
    'driveFolderId': 'folder-1',
    'driveCoversFolderId': 'covers-1',
    'lastRemoteModifiedTime': REMOTE_MODIFIED,
    'driveAccountHint': HINT,
}
AUTO_SYNC = {**CONNECTED_SETTINGS, 'autoSync': True}

# window.__gisMode: 'ok' (grant a token), 'cancel' (user closes the popup), 'pending' (popup open),
# 'hold' (popup open until window.__gisRelease() grants the token).
GIS_MOCK = """
(() => {
  window.__gis = { init: [], requests: [], revoked: [], events: [], stacks: [] };
  window.google = { accounts: { oauth2: {
    initTokenClient(config) {
      window.__gis.init.push({ client_id: config.client_id, scope: config.scope });
      return { requestAccessToken(overrides) {
        window.__gis.requests.push(overrides || {});
        // Called synchronously from a tap: the click is still the current event (null after a
        // timer or other task), and no await ran in between (the stack starts at the listener).
        window.__gis.events.push(window.event ? window.event.type : null);
        window.__gis.stacks.push(new Error().stack || '');
        const mode = window.__gisMode || 'ok';
        if (mode === 'ok') setTimeout(() => config.callback({ access_token: 'tok-new', expires_in: '3599' }), 0);
        if (mode === 'cancel') setTimeout(() => config.error_callback({ type: 'popup_closed' }), 0);
        if (mode === 'hold') window.__gisRelease = () => config.callback({ access_token: 'tok-new', expires_in: '3599' });
      } };
    },
    revoke(token, done) { window.__gis.revoked.push(token); if (done) done(); }
  } } };
  try {
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: {
      writeText(text) { window.__clip = text; return Promise.resolve(); } } });
  } catch (e) { /* ignore */ }
})();
"""

# navigator.onLine follows window.__online (true unless set to false), for the offline guard.
ONLINE_SWITCH = """
Object.defineProperty(Navigator.prototype, 'onLine', { configurable: true, get() { return window.__online !== false; } });
"""

errors, failures = [], []
console_log = []  # every console message of every page (the token must never appear)


def check(cond, msg):
    if not cond:
        failures.append(msg)
        print('  FAIL:', msg)
    else:
        print('  ok:', msg)


def seed_script(local=None, session=None, gis_mode='ok'):
    lines = [f'window.__gisMode = {json.dumps(gis_mode)};', "if (!sessionStorage.getItem('__seeded')) {"]
    for k, v in (local or {}).items():
        lines.append(f'localStorage.setItem({json.dumps(k)}, {json.dumps(json.dumps(v))});')
    for k, v in (session or {}).items():
        lines.append(f'sessionStorage.setItem({json.dumps(k)}, {json.dumps(json.dumps(v))});')
    # Seed only on the first document of the context, never on reloads.
    lines.append("sessionStorage.setItem('__seeded', '1');}")
    return ''.join(lines)


class RequestLog(list):
    """(method, url, body) per answered Drive request; tokens[i] is its Authorization header."""

    def __init__(self):
        super().__init__()
        self.tokens = []


def make_drive(status_override=None, email=HINT, fresh=False, missing_ids=(), about_status=200, media_failures=0,
               held=None, hold_if=None, auth_fail=None):
    """fresh: the account has no Plattenregal files yet. missing_ids: IDs that answer 404.
    about_status: HTTP status of the about endpoint (account email lookup).
    email: the account email, or a callable that gets the request's Authorization header.
    media_failures: how many catalog downloads (alt=media) answer 500 before succeeding.
    held: if a list, catalog downloads are not answered; a callable that answers is appended.
    hold_if: optional predicate (method, url, body); matching requests are held in `held` instead
    and answered normally when the callable is invoked.
    auth_fail: optional one-element list; while auth_fail[0] is true every request answers 401."""
    log = RequestLog()
    media_left = [media_failures]

    def handler(route):
        req = route.request
        url = req.url
        cors = {'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': '*',
                'Access-Control-Allow-Methods': 'GET, POST, PATCH, DELETE, OPTIONS'}
        if req.method == 'OPTIONS':
            return route.fulfill(status=204, headers=cors)
        body = req.post_data or ''
        if hold_if is not None and hold_if(req.method, url, body):
            held.append(lambda: answer(route, req, url, body))
            return None
        answer(route, req, url, body)

    def answer(route, req, url, body):
        cors = {'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': '*',
                'Access-Control-Allow-Methods': 'GET, POST, PATCH, DELETE, OPTIONS'}
        log.append((req.method, url, body))
        log.tokens.append(req.headers.get('authorization', ''))

        def reply(payload, status=200):
            route.fulfill(status=status, headers={**cors, 'Content-Type': 'application/json'},
                          body=json.dumps(payload))

        if status_override:
            return reply({'error': {'code': status_override}}, status_override)
        if auth_fail and auth_fail[0]:
            return reply({'error': {'code': 401}}, 401)
        if any(i in url or i in body for i in missing_ids):
            return reply({'error': {'code': 404, 'message': 'File not found'}}, 404)
        u = urlparse(url)
        qs = parse_qs(u.query)
        if u.path == '/drive/v3/about':
            if about_status != 200:
                return reply({'error': {'code': about_status}}, about_status)
            return reply({'user': {'emailAddress': email(req.headers.get('authorization', '')) if callable(email) else email}})
        if u.path == '/drive/v3/files' and req.method == 'GET':
            if fresh:
                return reply({'files': []})
            q = qs.get('q', [''])[0]
            if 'google-apps.folder' in q:
                return reply({'files': [{'id': 'folder-1', 'name': 'Plattenregal', 'modifiedTime': REMOTE_MODIFIED}]})
            return reply({'files': [{'id': 'file-1', 'name': 'catalog.json', 'modifiedTime': REMOTE_MODIFIED}]})
        if u.path == '/drive/v3/files' and req.method == 'POST':
            name = json.loads(body or '{}').get('name', '')
            return reply({'id': 'folder-B' if name == 'Plattenregal' else 'covers-B', 'name': name})
        if u.path == '/drive/v3/files/file-1':
            if qs.get('alt') == ['media']:
                if media_left[0] > 0:
                    media_left[0] -= 1
                    return reply({'error': {'code': 500}}, 500)
                if held is not None and hold_if is None:
                    held.append(lambda: reply(REMOTE_CATALOG))
                    return None
                return reply(REMOTE_CATALOG)
            return reply({'id': 'file-1', 'name': 'catalog.json', 'modifiedTime': REMOTE_MODIFIED, 'trashed': False})
        if u.path == '/upload/drive/v3/files' and req.method == 'POST':
            return reply({'id': 'file-B', 'modifiedTime': '2026-12-02T10:00:00.000Z'})
        if u.path.startswith('/upload/drive/v3/files/'):
            return reply({'id': 'file-1', 'modifiedTime': '2026-12-02T10:00:00.000Z'})
        return reply({'error': 'unexpected'}, 404)

    return log, handler


# The served storage-interface.js always gets a known DEFAULT_GOOGLE_CLIENT_ID ('' unless a scenario
# passes a fake preset), so the suite does not depend on the value the repository ships. No test
# hook in the app code: the served file is rewritten.
STORAGE_MODULE = 'js/storage/storage-interface.js'
PRESET_LINE = re.compile(r"^export const DEFAULT_GOOGLE_CLIENT_ID = '[^']*';$", re.M)


def preset_module(preset):
    with open(os.path.join(root, STORAGE_MODULE), encoding='utf-8', newline='') as fh:
        src = fh.read()
    line = f'export const DEFAULT_GOOGLE_CLIENT_ID = {json.dumps(preset)};'
    out, n = PRESET_LINE.subn(lambda _m: line, src)
    if n != 1:
        failures.append(f'DEFAULT_GOOGLE_CLIENT_ID line not found once in {STORAGE_MODULE} ({n})')
    return out


DRIVE_SCOPE = 'https://www.googleapis.com/auth/drive.file'


class FakeGoogle:
    """accounts.google.com for the automatic reconnect (issue #30). The reachability probe is a
    fetch of /gsi/client (the GIS script tag, resource type 'script', stays blocked); the trip is a
    document request to /o/oauth2/v2/auth, answered by a redirect to redirect_uri with the answer
    in the fragment.
    mode: 'grant' | 'error:<code>' | 'strand' (Google's page never sends the browser back) |
    'wrong-state' (a grant with another state) | 'narrow' (a grant without drive.file) |
    'stay' (204: the browser stays on the app page, which is then still alive). probe: 'ok' | 'fail' | 'hold' (until release_probe()).
    via: '302' (HTTP redirect) or 'page' (a 200 page that calls location.replace()).
    gis: what the GIS script tag gets: 'block' (aborted, the default: open_page() injects the mock
    before the page) or 'hold' (the first request waits for release_gis(), then every request is
    answered with the mock as the script itself; use with open_page(gis_mock=False))."""

    def __init__(self, mode='grant', probe='ok', via='302', gis='block'):
        self.mode, self.probe, self.via, self.gis = mode, probe, via, gis
        self.trips = []   # the query of each OAuth request
        self.probes = 0
        self.held = []
        self.gis_held = []

    def handle(self, route):
        req = route.request
        u = urlparse(req.url)
        if u.path == '/gsi/client' and req.resource_type == 'script' and self.gis == 'hold':
            if not self.gis_held:
                self.gis_held.append(route)
                return None
            return self._serve_gis(route)
        if u.path == '/gsi/client' and req.resource_type == 'fetch':
            self.probes += 1
            if self.probe == 'fail':
                return route.abort('internetdisconnected')
            if self.probe == 'hold':
                self.held.append(route)
                return None
            return route.fulfill(status=200, headers={'Content-Type': 'text/javascript'}, body='')
        if u.path == '/o/oauth2/v2/auth' and req.resource_type == 'document':
            q = {k: v[0] for k, v in parse_qs(u.query, keep_blank_values=True).items()}
            self.trips.append(q)
            if self.mode == 'stay':
                return route.fulfill(status=204, body='')
            if self.mode == 'strand':
                return route.fulfill(status=200, headers={'Content-Type': 'text/html'},
                                     body='<!doctype html><title>Google</title><p>stuck</p>')
            state = 'f' * 32 if self.mode == 'wrong-state' else q.get('state', '')
            if self.mode.startswith('error:'):
                answer = {'error': self.mode[len('error:'):], 'state': state}
            else:
                answer = {'access_token': 'tok-redirect', 'token_type': 'Bearer', 'expires_in': '3599',
                          'scope': 'openid' if self.mode == 'narrow' else DRIVE_SCOPE, 'state': state}
            target = f"{q.get('redirect_uri', '')}#{urlencode(answer)}"
            if self.via == 'page':
                return route.fulfill(status=200, headers={'Content-Type': 'text/html'},
                                     body=f'<!doctype html><script>location.replace({json.dumps(target)});</script>')
            return route.fulfill(status=302, headers={'Location': target})
        return route.abort()

    @staticmethod
    def _serve_gis(route):
        route.fulfill(status=200, headers={'Content-Type': 'text/javascript'}, body=GIS_MOCK)

    def release_gis(self):
        self._serve_gis(self.gis_held[0])

    def release_probe(self):
        held, self.held = self.held, []
        for route in held:
            route.fulfill(status=200, headers={'Content-Type': 'text/javascript'}, body='')


def module_client_keys(*client_ids):
    """clientKey() of js/core/drive-redirect.js for the armed fixtures, computed by the module itself."""
    script = ("import { clientKey } from './js/core/drive-redirect.js';"
              "console.log(JSON.stringify(JSON.parse(process.argv[1]).map(clientKey)));")
    out = subprocess.run(['node', '--input-type=module', '-e', script, json.dumps(client_ids)],
                         cwd=root, capture_output=True, text=True, check=True)
    return dict(zip(client_ids, json.loads(out.stdout)))


FAKE_PRESET = '000000000000-presetfake.apps.googleusercontent.com'
CLIENT_KEYS = module_client_keys('test-client.example', FAKE_PRESET, 'other-client.example')


def armed_marker(client='test-client.example', **extra):
    return {'clientKey': CLIENT_KEYS[client], 'blocked': False, 'strikes': 0, 'lastTripAt': 0, 'pending': None, **extra}


def wait_started(pg, timeout=5.0):
    """The app rendered its badge, or an automatic trip has left for accounts.google.com."""
    end = time.time() + timeout
    while time.time() < end:
        if pg.url.startswith('https://accounts.google.com/'):
            return
        try:
            if pg.evaluate("document.getElementById('sync-status-label')?.textContent || ''"):
                return
        except Exception:
            pass  # the document is being replaced (a trip leaving or returning)
        pg.wait_for_timeout(25)
    raise AssertionError(f'the app neither rendered nor left for Google ({pg.url})')


def open_page(browser, local=None, session=None, clock=False, gis_mode='ok', preset='', google=None, init=None,
              gis_mock=True, wait_until='load', **drive_opts):
    """preset: the DEFAULT_GOOGLE_CLIENT_ID the app is served with ('' or a fake value).
    google: a FakeGoogle for accounts.google.com (otherwise every request there is blocked).
    gis_mock=False: no GIS mock before the page (FakeGoogle(gis='hold') serves it as the script).
    wait_until: 'commit' while the GIS script is held (an async script delays the load event)."""
    ctx = browser.new_context(service_workers='block', locale='de-DE')
    ctx.set_default_timeout(5000)
    pg = ctx.new_page()
    pg.on('pageerror', lambda e: errors.append(f'pageerror: {e}'))
    pg.on('console', lambda m: console_log.append(m.text))
    log, drive = make_drive(**drive_opts)

    def router(route):
        url = route.request.url
        if url.startswith(base) and urlparse(url).path == f'/{STORAGE_MODULE}':
            return route.fulfill(status=200, content_type='text/javascript; charset=utf-8', body=preset_module(preset))
        if url.startswith(base):
            return route.continue_()
        if url.startswith('https://www.googleapis.com/'):
            return drive(route)
        if google and url.startswith('https://accounts.google.com/'):
            return google.handle(route)
        return route.abort()

    pg.route('**/*', router)
    pg.add_init_script(seed_script(local, session, gis_mode))
    if gis_mock:
        pg.add_init_script(GIS_MOCK)
    pg.add_init_script(ONLINE_SWITCH)
    if init:
        pg.add_init_script(init)
    if clock:
        pg.clock.install()
    pg.goto(f'{base}/index.html', wait_until=wait_until)
    if google:
        wait_started(pg)  # an automatic trip may leave the page meanwhile
    else:
        pg.wait_for_function("document.getElementById('sync-status-label').textContent !== ''")
    pg.wait_for_timeout(200)
    return ctx, pg, log


def badge(pg):
    return pg.evaluate("""() => ({
      label: document.getElementById('sync-status-label').textContent,
      cls: document.getElementById('btn-sync-status').className })""")


def is_reconnect(bd):
    return bd['label'] == 'Neu verbinden' and 'sync-warn' in bd['cls']


def gis(pg):
    return pg.evaluate('window.__gis')


def ls(pg, key):
    raw = pg.evaluate(f'localStorage.getItem({json.dumps(key)})')
    return json.loads(raw) if raw else None


def settings_open(pg):
    return pg.evaluate("document.getElementById('settings-modal').open")


def open_settings(pg):
    if not settings_open(pg):
        pg.click('#btn-open-settings')


def wait_label(pg, label, timeout=5000):
    # Intentionally swallows the timeout: the caller asserts the label afterwards and reports
    # a readable failure instead of a Playwright stack trace.
    try:
        pg.wait_for_function(
            f"document.getElementById('sync-status-label').textContent === {json.dumps(label)}", timeout=timeout)
    except Exception:
        pass


def name_lookups(log):
    """Drive list queries (lookups by name). Absent when the stored Drive IDs were reused."""
    return [u for m, u, _ in log if m == 'GET' and urlparse(u).path == '/drive/v3/files']


def used_ids(log, ids):
    return [u for _, u, body in log if any(i in u or i in body for i in ids)]


def conflict_open(pg):
    return pg.evaluate("document.getElementById('conflict-modal').open")


def uploads(log):
    return [(m, u) for m, u, _ in log if '/upload/' in u]


def poll_label(pg, label, timeout=5.0):
    # Python-side polling for pages with an installed fake clock (page timers do not advance).
    end = time.time() + timeout
    while time.time() < end and badge(pg)['label'] != label:
        time.sleep(0.05)


def poll(pg, cond, timeout=5.0):
    # Python-side polling for conditions on the fake Drive (its requests are answered here).
    end = time.time() + timeout
    while time.time() < end and not cond():
        pg.wait_for_timeout(50)
    return cond()


def valid_token(token='tok-valid', seconds=3600):
    return {'accessToken': token, 'expiresAt': now_ms() + seconds * 1000}


now_ms = lambda: int(time.time() * 1000)
EXPIRED = {'accessToken': 'tok-old', 'expiresAt': 0}

try:
    with sync_playwright() as p:
        launch = {'args': ['--no-proxy-server']}
        if os.path.exists(CHROME):
            launch['executable_path'] = CHROME
        b = p.chromium.launch(**launch)

        print('1. relaunch with an unexpired token')
        ctx, pg, log = open_page(b, local={SETTINGS_KEY: AUTO_SYNC, TOKEN_KEY: valid_token()})
        wait_label(pg, 'Synchronisiert')  # issue #2: the startup sync runs with the restored token
        bd = badge(pg)
        check(bd['label'] == 'Synchronisiert' and 'sync-ok' in bd['cls'], f'badge connected and synced ({bd})')
        check(len(gis(pg)['requests']) == 0, 'no requestAccessToken call')
        ctx.close()

        print('2. relaunch with an expired token, tap the badge, Konfig-Code, Trennen')
        ctx, pg, log = open_page(b, local={SETTINGS_KEY: CONNECTED_SETTINGS, TOKEN_KEY: EXPIRED})
        bd = badge(pg)
        check(is_reconnect(bd), f'badge reconnect/warn ({bd})')
        check(len(gis(pg)['requests']) == 0, 'no requestAccessToken call without a gesture')
        check(ls(pg, TOKEN_KEY) is None, 'expired token removed from localStorage')
        check(pg.locator('.toast').count() == 0, 'no toast at startup')
        pg.click('#btn-sync-status')
        wait_label(pg, 'Synchronisiert')
        g = gis(pg)
        check(g['requests'] == [{'prompt': '', 'login_hint': HINT}], f'requestAccessToken(prompt "", login_hint) ({g["requests"]})')
        check(badge(pg)['label'] == 'Synchronisiert', f'synced after reconnect ({badge(pg)})')
        check(not settings_open(pg), 'settings did not open')
        check(pg.locator('.media-card').count() == 2, 'remote catalog loaded')
        check((ls(pg, TOKEN_KEY) or {}).get('accessToken') == 'tok-new', 'new token stored in localStorage')
        s = ls(pg, SETTINGS_KEY)
        check(s.get('driveAccountHint') == HINT and s.get('driveFileId') == 'file-1', 'hint and Drive IDs kept')
        cat_raw = pg.evaluate(f'localStorage.getItem({json.dumps(CATALOG_KEY)})') or ''
        check('tok-new' not in cat_raw and HINT not in cat_raw and 'driveAccountHint' not in cat_raw,
              'token and hint not in catalog')
        check('tok-new' not in json.dumps(s), 'token not in settings')
        open_settings(pg)
        pg.click('#btn-copy-config-code')
        pg.wait_for_function('typeof window.__clip === "string"')
        clip = pg.evaluate('window.__clip')
        cfg = json.loads(base64.b64decode(clip.split(':', 1)[1]).decode('utf-8'))
        check(sorted(cfg) == ['geminiApiKey', 'geminiModel', 'googleClientId'], f'Konfig-Code fields ({sorted(cfg)})')
        check('tok-' not in json.dumps(cfg) and HINT not in json.dumps(cfg), 'Konfig-Code has no token or email')
        pg.click('#btn-gdrive-disconnect')
        pg.wait_for_timeout(200)
        check(ls(pg, TOKEN_KEY) is None, 'Trennen: token removed from localStorage')
        check(pg.evaluate(f'sessionStorage.getItem({json.dumps(TOKEN_KEY)})') is None, 'Trennen: token not in sessionStorage')
        check(ls(pg, SETTINGS_KEY).get('driveAccountHint') == '', 'Trennen: hint cleared')
        check(gis(pg)['revoked'] == ['tok-new'], 'Trennen: token revoked')
        bd = badge(pg)
        check(bd['label'] == 'Drive getrennt' and 'sync-warn' not in bd['cls'], f'badge after Trennen ({bd})')
        ctx.close()

        print('3. "Trennen" is reachable in the reconnect state')
        ctx, pg, log = open_page(b, local={SETTINGS_KEY: {**CONNECTED_SETTINGS, 'lastSyncedLocalUpdatedAt': REMOTE_MODIFIED},
                                           TOKEN_KEY: EXPIRED})
        open_settings(pg)
        check(pg.locator('#btn-gdrive-disconnect').is_visible(), 'Trennen visible')
        pg.click('#btn-gdrive-disconnect')
        pg.wait_for_timeout(200)
        s = ls(pg, SETTINGS_KEY)
        check(s.get('driveAccountHint') == '', 'hint cleared')
        check(all(s.get(k) is None for k in ('driveFileId', 'driveFolderId', 'driveCoversFolderId', 'lastRemoteModifiedTime',
                                       'lastSyncedLocalUpdatedAt')),
              'Drive link fields cleared')
        check(badge(pg)['label'] == 'Drive getrennt', f'badge after Trennen ({badge(pg)})')
        check(len(gis(pg)['requests']) == 0, 'no requestAccessToken call')
        ctx.close()

        print('4. no client ID: tapping the badge opens settings')
        ctx, pg, log = open_page(b)
        check(badge(pg)['label'] == 'Lokal', 'badge local')
        pg.click('#btn-sync-status')
        pg.wait_for_timeout(200)
        check(settings_open(pg), 'settings opened')
        check(not pg.locator('#btn-gdrive-disconnect').is_visible(), 'Trennen hidden without a Drive link')
        check(len(gis(pg)['requests']) == 0, 'no requestAccessToken call')
        pg.click('[data-close-modal="settings-modal"]')
        pg.click('#btn-add-media')
        check(pg.evaluate("document.getElementById('media-modal')?.open") is True, 'add-media dialog open')
        check(not pg.locator('#btn-delete-media').is_visible(), '"Löschen" hidden for a new item')
        check(not pg.locator('#btn-remove-cover').is_visible(), '"Cover entfernen" hidden without a cover')
        ctx.close()

        print('5. first-time connect from settings, then "Neu anmelden" with the same account')
        ctx, pg, log = open_page(b, local={SETTINGS_KEY: {'googleClientId': 'test-client.example'}})
        check(badge(pg)['label'] == 'Drive getrennt', f'badge before first connect ({badge(pg)})')
        pg.click('#btn-sync-status')
        pg.wait_for_timeout(200)
        check(settings_open(pg), 'badge opens settings before the first connect')
        pg.click('#btn-gdrive-connect')
        wait_label(pg, 'Synchronisiert')
        g = gis(pg)
        check(g['requests'] == [{'prompt': ''}], f'connect with prompt "" ({g["requests"]})')
        check(badge(pg)['label'] == 'Synchronisiert',
              f'synced after first connect ({badge(pg)}, toasts: {pg.locator(".toast").all_text_contents()})')
        check(ls(pg, SETTINGS_KEY).get('driveAccountHint') == HINT, 'hint stored after first connect')
        check(pg.locator('#btn-gdrive-connect').text_content() == 'Neu anmelden', 'settings show connected state')
        link_fields = ('driveFileId', 'driveFolderId', 'driveCoversFolderId')
        before = [ls(pg, SETTINGS_KEY).get(k) for k in link_fields]
        lookups_before = len(name_lookups(log))
        pg.click('#btn-gdrive-connect')
        pg.wait_for_function('window.__gis.requests.length === 2')
        pg.wait_for_timeout(500)
        r = gis(pg)['requests'][1]
        check(r == {'prompt': 'select_account'}, f'switch account request ({r})')
        after = [ls(pg, SETTINGS_KEY).get(k) for k in link_fields]
        check(after == before and len(name_lookups(log)) == lookups_before,
              f'same email keeps and reuses the Drive IDs ({before} -> {after})')
        check(badge(pg)['label'] == 'Synchronisiert', f'synced after re-login ({badge(pg)})')
        ctx.close()

        print('6. switch from account A to account B')
        settings_a = {**CONNECTED_SETTINGS, 'driveFileId': 'file-A', 'driveFolderId': 'folder-A',
                      'driveCoversFolderId': 'covers-A', 'driveAccountHint': 'a@example.com'}
        ctx, pg, log = open_page(b, local={SETTINGS_KEY: settings_a, TOKEN_KEY: valid_token()},
                                 email='b@example.com', fresh=True, missing_ids=('file-A', 'folder-A', 'covers-A'))
        open_settings(pg)
        pg.click('#btn-gdrive-connect')
        wait_label(pg, 'Synchronisiert')
        bd = badge(pg)
        check(bd['label'] == 'Synchronisiert', f'no Sync-Fehler after switching ({bd}, toasts: {pg.locator(".toast").all_text_contents()})')
        s = ls(pg, SETTINGS_KEY)
        check(s.get('driveAccountHint') == 'b@example.com', 'hint is account B')
        check((s.get('driveFileId'), s.get('driveFolderId'), s.get('driveCoversFolderId')) == ('file-B', 'folder-B', 'covers-B'),
              f'Drive IDs of account B ({s.get("driveFileId")}, {s.get("driveFolderId")}, {s.get("driveCoversFolderId")})')
        check(any(m == 'POST' and '/upload/drive/v3/files?' in u for m, u, _ in log), 'new catalog file created')
        check(not any(i in u or i in body for _, u, body in log for i in ('file-A', 'folder-A', 'covers-A')),
              'no request used account A IDs')
        ctx.close()

        print('7. a 401 from Drive clears the token and asks to reconnect')
        ctx, pg, log = open_page(b, status_override=401,
                                 local={SETTINGS_KEY: CONNECTED_SETTINGS, TOKEN_KEY: valid_token()})
        check(badge(pg)['label'] == 'Drive aktiv', 'connected before the 401')
        pg.click('#btn-sync-status')
        wait_label(pg, 'Neu verbinden')
        bd = badge(pg)
        check(is_reconnect(bd), f'badge reconnect after 401 ({bd})')
        check(ls(pg, TOKEN_KEY) is None, 'token cleared after 401')
        check(len(log) >= 1, 'Drive was called')
        check(len(gis(pg)['requests']) == 0, 'no requestAccessToken call without a gesture')
        ctx.close()

        print('8. local edit after the token expired mid-session')
        ctx, pg, log = open_page(b, clock=True, local={SETTINGS_KEY: CONNECTED_SETTINGS, TOKEN_KEY: valid_token(seconds=120)})
        check(badge(pg)['label'] == 'Drive aktiv', 'connected at start')
        pg.clock.set_system_time(now_ms() + 3600 * 1000)  # past expiry, fires no timers
        pg.click('#empty-demo-btn')
        pg.wait_for_timeout(100)
        check(is_reconnect(badge(pg)), f'badge reconnect after edit ({badge(pg)})')
        check(len(gis(pg)['requests']) == 0, 'no requestAccessToken call without a gesture')
        ctx.close()

        print('9. app resumes after the token expired')
        ctx, pg, log = open_page(b, clock=True, local={SETTINGS_KEY: CONNECTED_SETTINGS, TOKEN_KEY: valid_token(seconds=120)})
        check(badge(pg)['label'] == 'Drive aktiv', 'connected at start')
        pg.clock.set_system_time(now_ms() + 3600 * 1000)
        check(badge(pg)['label'] == 'Drive aktiv', 'badge unchanged until resume')
        pg.evaluate("document.dispatchEvent(new Event('visibilitychange'))")
        pg.wait_for_timeout(100)
        check(is_reconnect(badge(pg)), f'badge reconnect after resume ({badge(pg)})')
        check(len(gis(pg)['requests']) == 0, 'no requestAccessToken call')
        ctx.close()

        print('10. token gone between a debounced edit and its push')
        # Synced baseline and an empty local catalog: the startup sync is a no-op (issue #2).
        synced_empty = {'schemaVersion': 2, 'updatedAt': '2026-12-01T09:00:00.000Z', 'revision': 1, 'items': []}
        ctx, pg, log = open_page(b, clock=True, local={
            SETTINGS_KEY: {**AUTO_SYNC, 'lastSyncedLocalUpdatedAt': synced_empty['updatedAt']},
            TOKEN_KEY: valid_token(seconds=120), CATALOG_KEY: synced_empty})
        check(not any('alt=media' in u for _, u, _ in log), 'startup sync downloaded nothing')
        pg.click('#empty-demo-btn')
        check(badge(pg)['label'] == 'Synchronisiere…', f'push scheduled ({badge(pg)})')
        pg.clock.set_system_time(now_ms() + 3600 * 1000)
        pg.clock.run_for(3000)
        pg.wait_for_timeout(100)
        check(is_reconnect(badge(pg)), f'badge not stuck after the debounced push ({badge(pg)})')
        check(not any('/upload/' in u for _, u, _ in log), 'nothing uploaded with the expired token')
        ctx.close()

        print('11. user closes the sign-in popup')
        ctx, pg, log = open_page(b, gis_mode='cancel', local={SETTINGS_KEY: CONNECTED_SETTINGS, TOKEN_KEY: EXPIRED})
        pg.click('#btn-sync-status')
        pg.wait_for_selector('.toast')
        check(len(gis(pg)['requests']) == 1, 'one requestAccessToken call')
        check(is_reconnect(badge(pg)), f'badge stays reconnect/warn ({badge(pg)})')
        check(not settings_open(pg), 'settings did not open')
        ctx.close()

        print('12. a second tap while the popup is pending is ignored')
        ctx, pg, log = open_page(b, gis_mode='pending', local={SETTINGS_KEY: CONNECTED_SETTINGS, TOKEN_KEY: EXPIRED})
        pg.click('#btn-sync-status')
        pg.click('#btn-sync-status')
        pg.wait_for_timeout(200)
        check(len(gis(pg)['requests']) == 1, f'one requestAccessToken call ({gis(pg)["requests"]})')
        pg.evaluate("document.dispatchEvent(new Event('visibilitychange'))")
        pg.click('#btn-sync-status')
        pg.wait_for_timeout(200)
        check(len(gis(pg)['requests']) == 2, 'a tap after resume is not blocked by a popup that never answered')
        ctx.close()

        a_ids = ('file-A', 'folder-A', 'covers-A')

        print('13. "Trennen" with account A, then connect as account B')
        ctx, pg, log = open_page(b, local={SETTINGS_KEY: settings_a, TOKEN_KEY: valid_token()},
                                 email='b@example.com', fresh=True, missing_ids=a_ids)
        open_settings(pg)
        pg.click('#btn-gdrive-disconnect')
        pg.wait_for_timeout(200)
        check(badge(pg)['label'] == 'Drive getrennt', f'badge after Trennen ({badge(pg)})')
        pg.click('#btn-gdrive-connect')
        wait_label(pg, 'Synchronisiert')
        check(gis(pg)['requests'] == [{'prompt': ''}], f'connect with prompt "" and no hint ({gis(pg)["requests"]})')
        check(badge(pg)['label'] == 'Synchronisiert', f'synced as account B ({badge(pg)}, toasts: {pg.locator(".toast").all_text_contents()})')
        check(not used_ids(log, a_ids), 'no request used account A IDs')
        s = ls(pg, SETTINGS_KEY)
        check((s.get('driveFileId'), s.get('driveAccountHint')) == ('file-B', 'b@example.com'), 'linked to account B')
        ctx.close()

        print('14. "Neu anmelden" (select_account) while the account email cannot be read')
        ctx, pg, log = open_page(b, local={SETTINGS_KEY: settings_a, TOKEN_KEY: valid_token()},
                                 about_status=500, fresh=True, missing_ids=a_ids)
        open_settings(pg)
        pg.click('#btn-gdrive-connect')
        wait_label(pg, 'Synchronisiert')
        check(gis(pg)['requests'] == [{'prompt': 'select_account'}], f'select_account ({gis(pg)["requests"]})')
        check(badge(pg)['label'] == 'Synchronisiert', f'synced ({badge(pg)}, toasts: {pg.locator(".toast").all_text_contents()})')
        s = ls(pg, SETTINGS_KEY)
        check(s.get('driveAccountHint') == '', 'hint cleared')
        check(not used_ids(log, a_ids) and s.get('driveFileId') == 'file-B', 'Drive IDs reset and relinked')
        ctx.close()

        print('15. badge reconnect while the account email cannot be read')
        ctx, pg, log = open_page(b, local={SETTINGS_KEY: CONNECTED_SETTINGS, TOKEN_KEY: EXPIRED}, about_status=500)
        pg.click('#btn-sync-status')
        wait_label(pg, 'Synchronisiert')
        check(gis(pg)['requests'] == [{'prompt': '', 'login_hint': HINT}], f'reconnect with hint ({gis(pg)["requests"]})')
        check(badge(pg)['label'] == 'Synchronisiert', f'synced ({badge(pg)})')
        s = ls(pg, SETTINGS_KEY)
        check(s.get('driveAccountHint') == HINT, 'hint kept')
        check(s.get('driveFileId') == 'file-1' and not name_lookups(log), 'Drive IDs kept and reused')
        ctx.close()

        print('16. stored hint differs from the Drive email only in case')
        ctx, pg, log = open_page(b, local={SETTINGS_KEY: {**CONNECTED_SETTINGS, 'driveAccountHint': 'User@Example.com'},
                                           TOKEN_KEY: EXPIRED})
        pg.click('#btn-sync-status')
        wait_label(pg, 'Synchronisiert')
        check(badge(pg)['label'] == 'Synchronisiert', f'synced ({badge(pg)})')
        s = ls(pg, SETTINGS_KEY)
        check(s.get('driveFileId') == 'file-1' and not name_lookups(log), 'Drive IDs kept and reused')
        check(s.get('driveAccountHint') == HINT, 'hint updated to the Drive email')
        ctx.close()

        # A local catalog that differs from REMOTE_CATALOG (other items, newer updatedAt).
        local_cat = {'schemaVersion': 2, 'updatedAt': '2026-12-05T10:00:00.000Z', 'revision': 9,
                     'items': [{'id': 'l1', 'artist': 'Local', 'title': 'Local One', 'format': 'Vinyl'}]}

        print('17. "Trennen", reconnect the same account with differing catalogs')
        ctx, pg, log = open_page(b, local={SETTINGS_KEY: CONNECTED_SETTINGS, TOKEN_KEY: valid_token(), CATALOG_KEY: local_cat})
        open_settings(pg)
        pg.click('#btn-gdrive-disconnect')
        pg.wait_for_timeout(200)
        pg.click('#btn-gdrive-connect')
        wait_label(pg, 'Abgleich nötig')
        check(conflict_open(pg) is True, 'conflict dialog open')
        check(badge(pg)['label'] == 'Abgleich nötig', f'badge ({badge(pg)})')
        check(not uploads(log), f'nothing uploaded ({uploads(log)})')
        s = ls(pg, SETTINGS_KEY)
        check(s.get('driveFileId') == 'file-1' and s.get('driveAccountHint') == HINT, 'relinked by name to the same file')
        ctx.close()

        print('18. "Trennen", reconnect with a failing first pull, then a local edit')
        # Auto-sync on for the edit's auto-push; an expired token keeps the startup sync from
        # consuming the failing download.
        ctx, pg, log = open_page(b, media_failures=1,
                                 local={SETTINGS_KEY: AUTO_SYNC, TOKEN_KEY: EXPIRED, CATALOG_KEY: local_cat})
        open_settings(pg)
        pg.click('#btn-gdrive-disconnect')
        pg.wait_for_timeout(200)
        pg.click('#btn-gdrive-connect')
        wait_label(pg, 'Sync-Fehler')
        check(badge(pg)['label'] == 'Sync-Fehler', f'first pull failed ({badge(pg)})')
        s = ls(pg, SETTINGS_KEY)
        check(s.get('lastRemoteModifiedTime') is None and s.get('lastSyncedLocalUpdatedAt') is None,
              'no baseline after the failed pull')
        pg.click('[data-close-modal="settings-modal"]')
        # A real catalog edit (selecting a sorting is not one): new notes for the item.
        pg.click('.media-card')
        pg.wait_for_function("document.getElementById('media-modal').open")
        pg.fill('#field-notes', 'local edit')
        pg.click('#btn-save-media')
        pg.wait_for_function("!document.getElementById('media-modal').open")
        try:
            pg.wait_for_function("document.getElementById('conflict-modal').open", timeout=5000)
        except Exception:
            pass  # asserted below
        check(not uploads(log), f'remote catalog not overwritten ({uploads(log)})')
        check(conflict_open(pg) is True, 'conflict dialog open')
        # issue #2: the auto-push runs a full sync, which finds the conflict before uploading.
        check(badge(pg)['label'] == 'Abgleich nötig', f'badge ({badge(pg)})')
        ctx.close()

        print('19. signed in before, but the first sync never stored a file ID')
        ctx, pg, log = open_page(b, local={SETTINGS_KEY: {'googleClientId': 'test-client.example', 'driveAccountHint': HINT},
                                           TOKEN_KEY: EXPIRED})
        check(is_reconnect(badge(pg)), f'badge reconnect/warn ({badge(pg)})')
        open_settings(pg)
        check(pg.locator('#btn-gdrive-disconnect').is_visible(), 'Trennen visible')
        pg.click('[data-close-modal="settings-modal"]')
        pg.click('#btn-sync-status')
        wait_label(pg, 'Synchronisiert')
        check(gis(pg)['requests'] == [{'prompt': '', 'login_hint': HINT}], f'reconnect from the badge ({gis(pg)["requests"]})')
        check(not settings_open(pg), 'settings did not open')
        check(ls(pg, SETTINGS_KEY).get('driveFileId') == 'file-1', 'linked after the reconnect')
        ctx.close()

        print('20. settings from an older version (Drive IDs, no hint), reconnect as account B')
        legacy_a = {k: v for k, v in settings_a.items() if k != 'driveAccountHint'}
        ctx, pg, log = open_page(b, local={SETTINGS_KEY: legacy_a, TOKEN_KEY: EXPIRED},
                                 email='b@example.com', fresh=True, missing_ids=a_ids)
        check(is_reconnect(badge(pg)), f'badge reconnect/warn ({badge(pg)})')
        pg.click('#btn-sync-status')
        wait_label(pg, 'Synchronisiert')
        check(gis(pg)['requests'] == [{'prompt': ''}], f'reconnect without a hint ({gis(pg)["requests"]})')
        check(badge(pg)['label'] == 'Synchronisiert', f'synced as account B ({badge(pg)})')
        check(not used_ids(log, a_ids), 'no request used account A IDs')
        s = ls(pg, SETTINGS_KEY)
        check((s.get('driveFileId'), s.get('driveAccountHint')) == ('file-B', 'b@example.com'), 'relinked to account B')
        ctx.close()

        print('21. app resumes after the token expired while the badge showed "Sync-Fehler"')
        ctx, pg, log = open_page(b, clock=True, media_failures=1,
                                 local={SETTINGS_KEY: CONNECTED_SETTINGS, TOKEN_KEY: valid_token(seconds=120)})
        pg.click('#btn-sync-status')
        poll_label(pg, 'Sync-Fehler')
        check(badge(pg)['label'] == 'Sync-Fehler', f'sync failed while connected ({badge(pg)})')
        pg.clock.set_system_time(now_ms() + 3600 * 1000)
        pg.evaluate("document.dispatchEvent(new Event('visibilitychange'))")
        pg.wait_for_timeout(100)
        check(is_reconnect(badge(pg)), f'badge reconnect after resume ({badge(pg)})')
        check(len(gis(pg)['requests']) == 0, 'no requestAccessToken call')
        ctx.close()

        print('22. "Trennen" while a sync is downloading the catalog')
        held = []
        ctx, pg, log = open_page(b, held=held, local={SETTINGS_KEY: CONNECTED_SETTINGS, TOKEN_KEY: valid_token()})
        open_settings(pg)
        pg.click('#btn-gdrive-sync-now')
        for _ in range(100):
            if held:
                break
            pg.wait_for_timeout(50)
        check(len(held) == 1, 'catalog download in flight')
        pg.click('#btn-gdrive-disconnect')
        pg.wait_for_timeout(100)
        for answer in held:
            answer()
        pg.wait_for_timeout(500)
        s = ls(pg, SETTINGS_KEY)
        check(all(s.get(k) is None for k in ('driveFileId', 'driveFolderId', 'driveCoversFolderId', 'lastRemoteModifiedTime'))
              and s.get('driveAccountHint') == '', f'settings stay unlinked ({s})')
        check(badge(pg)['label'] == 'Drive getrennt', f'badge ({badge(pg)})')
        check(pg.locator('.media-card').count() == 0, 'remote catalog not applied')
        ctx.close()

        print('23. "Trennen" and connect account B while an old push uploads a cover')
        # Since issue #2 the push runs inside a sync: account A's startup sync finds no catalog
        # file (fresh Drive) and creates one, uploading the cover first. Syncs run one at a time,
        # so account B's sync waits for the old one: the held cover lookup is answered after the
        # connect, and the old push must stop before writing a catalog.
        held = []
        cover_cat = {'schemaVersion': 2, 'updatedAt': '2026-12-05T10:00:00.000Z', 'revision': 9,
                     'items': [{'id': 'c1', 'artist': 'Cover', 'title': 'Own Photo', 'format': 'Vinyl', 'hasLocalCover': True}]}
        ctx, pg, log = open_page(b, held=held, hold_if=lambda m, u, body: 'covers-A' in u and not held,
                                 email='b@example.com', fresh=True,
                                 local={SETTINGS_KEY: settings_a, TOKEN_KEY: valid_token(), CATALOG_KEY: cover_cat})
        # First load with auto-sync off: store the cover photo and wait for it, then turn the
        # startup sync on and reload.
        pg.evaluate('''async () => {
          const cache = await caches.open('plattenregal-covers-v1');
          await cache.put(new URL('./_local_covers/c1.jpg', location.href).href,
            new Response(new Blob(['fake-jpeg'], { type: 'image/jpeg' }), { headers: { 'Content-Type': 'image/jpeg' } }));
        }''')
        pg.evaluate(f'''() => {{
          const s = JSON.parse(localStorage.getItem({json.dumps(SETTINGS_KEY)}));
          localStorage.setItem({json.dumps(SETTINGS_KEY)}, JSON.stringify({{ ...s, autoSync: true }}));
        }}''')
        check(not log, 'no Drive request before the reload')
        pg.reload(wait_until='load')
        check(poll(pg, lambda: len(held) == 1), 'cover upload of the old push in flight')
        open_settings(pg)
        pg.click('#btn-gdrive-disconnect')
        wait_label(pg, 'Drive getrennt')
        pg.click('#btn-gdrive-connect')
        check(poll(pg, lambda: any('/drive/v3/about' in u for _, u, _ in log)), 'signed in as account B')
        catalog_writes = lambda: [(m, u, body) for m, u, body in log if '/upload/' in u and 'catalog.json' in body]
        check(not catalog_writes(), 'no catalog upload while the old push is held')
        for answer in held:
            answer()
        wait_label(pg, 'Synchronisiert')
        check(ls(pg, SETTINGS_KEY).get('driveFileId') == 'file-B', 'connected as account B')
        writes = catalog_writes()
        check(len(writes) == 1 and 'folder-A' not in writes[0][2] and 'file-A' not in writes[0][1],
              f'only account B\'s catalog was written ({[(m, u) for m, u, _ in writes]})')
        write_tokens = [log.tokens[i] for i, (m, u, body) in enumerate(log) if '/upload/' in u and 'catalog.json' in body]
        check(write_tokens == ['Bearer tok-new'], f'the only catalog write carries account B\'s token ({write_tokens})')
        check(badge(pg)['label'] == 'Synchronisiert', f'badge ({badge(pg)})')
        ctx.close()

        print('24. settings and Konfig-Codes with the old default model gemini-2.5-flash')
        NEW_MODEL, OLD_MODEL = 'gemini-3.5-flash-lite', 'gemini-2.5-flash'
        ctx, pg, log = open_page(b, local={SETTINGS_KEY: {'geminiModel': OLD_MODEL, 'geminiApiKey': 'k-1', 'autoSync': False}})
        open_settings(pg)
        model_input = lambda: pg.input_value('#setting-gemini-model')
        check(model_input() == NEW_MODEL, f'stored old default shown as the new default ({model_input()})')
        options = pg.evaluate("[...document.querySelectorAll('#gemini-models option')].map((o) => o.value)")
        check(options and options[0] == NEW_MODEL and not any(o.startswith('gemini-2.5') for o in options),
              f'model suggestions ({options})')
        pg.click('#btn-save-settings')
        check(ls(pg, SETTINGS_KEY).get('geminiModel') == NEW_MODEL, 'saving stores the new default')
        pg.fill('#setting-gemini-model', f'  {OLD_MODEL} ')
        pg.click('#btn-save-settings')
        check(ls(pg, SETTINGS_KEY).get('geminiModel') == NEW_MODEL and model_input() == NEW_MODEL,
              f'a typed old default is saved as the new default ({model_input()})')

        def import_code(cfg):
            code = 'PLATTENREGAL_CFG:' + base64.b64encode(json.dumps(cfg).encode('utf-8')).decode('ascii')
            pg.once('dialog', lambda d: d.accept(code))
            pg.click('#btn-import-config-code')
            pg.wait_for_timeout(100)

        import_code({'googleClientId': '', 'geminiApiKey': 'k-2', 'geminiModel': 'gemini-3.6-flash'})
        s = ls(pg, SETTINGS_KEY)
        check(s.get('geminiModel') == 'gemini-3.6-flash' and s.get('geminiApiKey') == 'k-2', f'Konfig-Code model kept ({s.get("geminiModel")})')
        import_code({'googleClientId': '', 'geminiApiKey': 'k-3', 'geminiModel': OLD_MODEL})
        s = ls(pg, SETTINGS_KEY)
        check(s.get('geminiModel') == NEW_MODEL and s.get('geminiApiKey') == 'k-3' and model_input() == NEW_MODEL,
              f'Konfig-Code with the old default imports the new default ({s.get("geminiModel")}, {model_input()})')
        check(not log, f'no Drive request ({log})')
        ctx.close()

        print('25. Konfig-Code import on a phone: mangled code, result next to the buttons, toasts above dialogs')
        ctx, pg, log = open_page(b, local={SETTINGS_KEY: {'autoSync': False}})
        pg.set_viewport_size({'width': 390, 'height': 844})
        CFG25 = {'googleClientId': 'cid-25.apps.googleusercontent.com', 'geminiApiKey': 'k-25', 'geminiModel': 'gemini-3.6-flash'}
        code = 'PLATTENREGAL_CFG:' + base64.b64encode(json.dumps(CFG25).encode('utf-8')).decode('ascii')
        result_text = lambda: pg.text_content('#config-code-result') or ''
        container_host = lambda: pg.evaluate("document.getElementById('toast-container').parentElement.id || 'body'")

        def toast_on_top(text):
            # The container ignores pointer events, which elementFromPoint honors; check with them on.
            return pg.evaluate('''(text) => {
              const c = document.getElementById('toast-container');
              const t = [...c.querySelectorAll('.toast')].find((el) => el.textContent === text);
              if (!t) return 'missing';
              c.style.pointerEvents = 'auto';
              const r = t.getBoundingClientRect();
              const hit = document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2);
              c.style.pointerEvents = '';
              return t.contains(hit) ? 'on top' : `covered by ${hit && (hit.id || hit.className || hit.tagName)}`;
            }''', text)

        def paste(text):
            pg.once('dialog', lambda d: d.accept(text) if text is not None else d.dismiss())
            pg.click('#btn-import-config-code')
            pg.wait_for_timeout(100)

        open_settings(pg)
        mangled = 'Konfig-Code:\n' + code[:25] + ' \u00a0' + code[25:60] + '\u200b\n ' + code[60:] + '.'
        paste(mangled)
        s = ls(pg, SETTINGS_KEY)
        check(s.get('googleClientId') == CFG25['googleClientId'] and s.get('geminiApiKey') == 'k-25'
              and s.get('geminiModel') == 'gemini-3.6-flash', f'mangled code imported ({s})')
        ok_msg = 'Konfig-Code übernommen. Als Nächstes „Mit Google verbinden“, um deine Sammlung zu laden.'
        check(result_text() == f'✓ {ok_msg}', f'success next to the buttons ({result_text()})')
        check(container_host() == 'settings-modal', f'toast container in the open dialog ({container_host()})')
        check(toast_on_top(ok_msg) == 'on top', f'success toast above the dialog ({toast_on_top(ok_msg)})')

        damaged_msg = 'Der Konfig-Code ist unvollständig oder beschädigt. Bitte auf dem anderen Gerät neu kopieren und vollständig einfügen.'
        paste(code[:-12])
        check(ls(pg, SETTINGS_KEY) == s, 'cut-off code changes nothing')
        check(result_text() == f'✕ {damaged_msg}', f'error next to the buttons ({result_text()})')
        check(toast_on_top(damaged_msg) == 'on top', f'error toast above the dialog ({toast_on_top(damaged_msg)})')
        paste('')
        check(result_text() == '✕ Kein Konfig-Code eingefügt.', f'empty input reported ({result_text()})')
        paste(None)
        check(result_text() == '✕ Kein Konfig-Code eingefügt.' and ls(pg, SETTINGS_KEY) == s, 'cancel changes nothing')
        save_error = 'Die Einstellungen ließen sich auf diesem Gerät nicht speichern (Browser-Speicher voll oder gesperrt).'
        pg.evaluate('''(key) => {
          window.__setItem = Storage.prototype.setItem;
          Storage.prototype.setItem = function (k, v) {
            if (k === key) throw new DOMException('quota', 'QuotaExceededError');
            return window.__setItem.call(this, k, v);
          };
        }''', SETTINGS_KEY)
        paste('PLATTENREGAL_CFG:' + base64.b64encode(json.dumps({**CFG25, 'geminiApiKey': 'k-26'}).encode('utf-8')).decode('ascii'))
        pg.evaluate('() => { Storage.prototype.setItem = window.__setItem; }')
        check(result_text() == f'✕ {save_error}', f'failed write reported next to the buttons ({result_text()})')
        check(toast_on_top(save_error) == 'on top', 'failed write toast above the dialog')
        check(ls(pg, SETTINGS_KEY) == s, 'nothing stored after the failed write')

        # Taps go through toasts: the footer button under a fresh toast still closes the dialog.
        pg.click('#btn-save-settings')
        check(toast_on_top('Einstellungen lokal gespeichert.') == 'on top', 'save toast above the dialog')
        pg.click('#settings-modal .modal-footer [data-close-modal="settings-modal"]')
        check(not settings_open(pg), 'dialog closed by a tap next to the toasts')
        check(container_host() == 'body', f'toast container back in <body> ({container_host()})')
        check(toast_on_top('Einstellungen lokal gespeichert.') == 'on top', 'toast still shown after closing')
        open_settings(pg)
        pg.wait_for_timeout(50)
        check(container_host() == 'settings-modal', f'toast container follows a reopened dialog ({container_host()})')
        check(toast_on_top('Einstellungen lokal gespeichert.') == 'on top', 'running toast above the reopened dialog')
        check(result_text() == '', 'result cleared when the dialog opens again')
        check(not log, f'no Drive request ({log})')
        ctx.close()


        # --- Issue #19: empty-state onboarding and the preset Client ID ---
        EMPTY_TITLE = 'Dein Plattenregal ist noch leer'
        EMPTY_TEXT = 'Starte lokal mit deinem ersten Medium oder hole deine bestehende Sammlung von Google Drive.'
        EMPTY_HINT = 'Schon eine Sammlung auf Google Drive? Dann zuerst verbinden, nicht die Demo laden.'
        EMPTY_SETTINGS_LINE = 'Gemini-API-Key oder Konfig-Code: in den Einstellungen.'
        NO_CLIENT_ID_TOAST = 'Für Google Drive zuerst eine OAuth Client-ID eintragen oder einen Konfig-Code einfügen.'
        PULL_TOAST = 'Katalog von Google Drive aktualisiert (2 Medien).'
        PRESET_PLACEHOLDER = 'Voreingestellt – eigene Client-ID optional'
        PRESET_STATUS = 'Voreingestellte Client-ID aktiv, aktuell nicht verbunden.'
        FAKE_ENTERED = '111111111111-enteredfake.apps.googleusercontent.com'

        def empty_state(pg):
            return pg.evaluate("""() => {
              const root = document.querySelector('#catalog-root .empty-state');
              if (!root) return null;
              const text = (sel) => root.querySelector(sel)?.textContent.trim() ?? null;
              const visible = (el) => Boolean(el && el.offsetParent !== null);
              return {
                title: text('h3'),
                text: text('.empty-intro'),
                buttons: [...root.querySelectorAll('.empty-actions button')].filter(visible)
                  .map((b) => ({ id: b.id, text: b.textContent.trim(), cls: b.className })),
                hint: visible(root.querySelector('.empty-hint')) ? text('.empty-hint') : null,
                settingsLine: text('.empty-settings-line'),
                settingsButton: root.querySelector('.empty-settings-line button')?.id || null,
              };
            }""")

        def toast_texts(pg):
            return pg.locator('.toast').all_text_contents()

        def wait_toast(pg, text, timeout=5000):
            try:
                pg.wait_for_function(
                    f"[...document.querySelectorAll('.toast')].some((t) => t.textContent === {json.dumps(text)})",
                    timeout=timeout)
                return True
            except Exception:
                return False

        def tapped_synchronously(pg):
            # requestAccessToken ran synchronously in the tap's click listener: the click is the
            # current event (catches an await on a timer or another task) and the stack has the
            # listener's frame without any resumed async frame (catches an await on a promise).
            g = gis(pg)
            return (bool(g['events']) and all(e == 'click' for e in g['events'])
                    and all('at HTMLButtonElement.' in st and 'at async' not in st for st in g['stacks']))

        def all_local_storage(pg):
            return pg.evaluate("Object.keys(localStorage).map((k) => k + '=' + localStorage.getItem(k)).join('\\n')")

        def copy_config_code(pg):
            open_settings(pg)
            pg.evaluate('window.__clip = undefined')
            pg.click('#btn-copy-config-code')
            pg.wait_for_function('typeof window.__clip === "string"')
            clip = pg.evaluate('window.__clip')
            return json.loads(base64.b64decode(clip.split(':', 1)[1]).decode('utf-8'))

        def close_settings(pg):
            pg.click('[data-close-modal="settings-modal"]')

        def export_json(pg):
            open_settings(pg)
            with pg.expect_download() as info:
                pg.click('#btn-export-json')
            with open(info.value.path(), encoding='utf-8') as fh:
                return fh.read()

        def drive_controls(pg):
            # Visible empty-state Drive controls (button and hint).
            return pg.evaluate("[...document.querySelectorAll('.empty-onboarding .js-empty-drive')]"
                               ".filter((el) => el.offsetParent !== null).length")

        NEXT_STEP = 'Konfig-Code übernommen. Als Nächstes „Mit Google verbinden“, um deine Sammlung zu laden.'

        print('26. empty state: texts, button order, "Lokal starten", "Einstellungen", demo; filter-empty unchanged')
        ctx, pg, log = open_page(b, local={SETTINGS_KEY: {'autoSync': False}})
        es = empty_state(pg)
        check(es is not None and es['title'] == EMPTY_TITLE and es['text'] == EMPTY_TEXT, f'heading and text ({es})')
        ids = [x['id'] for x in es['buttons']]
        check(ids == ['empty-add-btn', 'empty-drive-btn', 'empty-demo-btn'], f'button order ({ids})')
        check([x['text'] for x in es['buttons']] == ['Lokal starten (+ Medium)', 'Mit Google Drive verbinden', 'Demo-Sammlung laden'],
              f'button texts ({[x["text"] for x in es["buttons"]]})')
        cls = [x['cls'] for x in es['buttons']]
        check('btn-primary' in cls[0] and 'btn-secondary' in cls[1] and 'btn-ghost' in cls[2]
              and 'btn-primary' not in cls[1] + cls[2], f'primary, secondary, quiet ({cls})')
        check(es['hint'] == EMPTY_HINT, f'hint line ({es["hint"]})')
        check(es['settingsLine'] == EMPTY_SETTINGS_LINE and es['settingsButton'] == 'empty-settings-btn',
              f'settings line with a link-style button ({es["settingsLine"]}, {es["settingsButton"]})')
        check('btn-link' in pg.get_attribute('#empty-settings-btn', 'class'), 'settings button is link-style')
        pg.click('#empty-add-btn')
        check(pg.evaluate("document.getElementById('media-modal').open") is True, '"Lokal starten" opens the add dialog')
        check(not pg.locator('#btn-delete-media').is_visible(), 'add dialog for a new item')
        pg.keyboard.press('Escape')
        pg.wait_for_function("!document.querySelector('dialog[open]')")
        pg.click('#empty-settings-btn')
        check(settings_open(pg), '"Einstellungen" opens Settings')
        close_settings(pg)
        pg.click('#empty-demo-btn')
        check(wait_toast(pg, 'Demo-Sammlung geladen.'), f'demo loaded ({toast_texts(pg)})')
        check(pg.locator('.media-card').count() == 6 and empty_state(pg) is None, 'demo cards, no empty state')
        pg.fill('#search-input', 'zzzz-kein-treffer')
        es = empty_state(pg)
        check(es is not None and es['title'] == 'Keine Treffer für deine Filter' and es['buttons'] == []
              and es['hint'] is None and es['settingsLine'] is None, f'filter-empty state unchanged ({es})')
        check(pg.locator('#empty-drive-btn').count() == 0, 'no Drive button in the filter-empty state')
        check(not gis(pg)['requests'] and not log, 'no sign-in, no Drive request')
        ctx.close()

        print('27. "Mit Google Drive verbinden" without any Client ID: Settings at the Client ID field, toast')
        ctx, pg, log = open_page(b, local={SETTINGS_KEY: {'autoSync': False}})
        pg.click('#empty-drive-btn')
        check(settings_open(pg), 'Settings opened')
        check(pg.evaluate('document.activeElement && document.activeElement.id') == 'setting-client-id',
              f'focus on the Client ID field ({pg.evaluate("document.activeElement && document.activeElement.id")})')
        check(wait_toast(pg, NO_CLIENT_ID_TOAST), f'toast ({toast_texts(pg)})')
        check(pg.locator('.toast-info', has_text=NO_CLIENT_ID_TOAST).count() == 1, 'info toast')
        check(not gis(pg)['requests'] and not gis(pg)['init'], f'no requestAccessToken call ({gis(pg)})')
        check(not log, 'no Drive request')
        check(badge(pg)['label'] == 'Lokal', f'badge ({badge(pg)})')
        ctx.close()

        print('28. entered Client ID, Drive holds a catalog: one tap signs in and pulls without a dialog')
        ctx, pg, log = open_page(b, local={SETTINGS_KEY: {'googleClientId': 'test-client.example', 'autoSync': False}})
        check(badge(pg)['label'] == 'Drive getrennt', f'badge before ({badge(pg)})')
        pg.click('#empty-drive-btn')
        wait_label(pg, 'Synchronisiert')
        g = gis(pg)
        check(g['requests'] == [{'prompt': ''}], f'one requestAccessToken with prompt "" ({g["requests"]})')
        check(tapped_synchronously(pg), f'requestAccessToken ran inside the tap ({g["events"]}, {g["stacks"]})')
        check([i['client_id'] for i in g['init']] == ['test-client.example'], f'entered Client ID used ({g["init"]})')
        check(pg.locator('.media-card').count() == 2, 'Drive catalog shown')
        check(not conflict_open(pg), 'no conflict dialog')
        check(wait_toast(pg, PULL_TOAST), f'pull toast ({toast_texts(pg)})')
        check(not settings_open(pg), 'Settings did not open')
        check(not uploads(log), f'nothing uploaded ({uploads(log)})')
        ctx.close()

        print('29. entered Client ID, empty Drive: catalog.json created, empty state stays; Drive button only while disconnected')
        ctx, pg, log = open_page(b, fresh=True, local={SETTINGS_KEY: {'googleClientId': 'test-client.example', 'autoSync': False}})
        pg.click('#empty-drive-btn')
        wait_label(pg, 'Synchronisiert')
        check(gis(pg)['requests'] == [{'prompt': ''}] and tapped_synchronously(pg), f'one sign-in from the tap ({gis(pg)["requests"]})')
        check(any(m == 'POST' and '/upload/drive/v3/files?' in u for m, u, _ in log), 'catalog.json created')
        check(wait_toast(pg, 'Ordner /Plattenregal/catalog.json auf Google Drive angelegt.'), f'toast ({toast_texts(pg)})')
        es = empty_state(pg)
        check(es is not None and es['title'] == EMPTY_TITLE, 'empty state stays')
        check(es and [x['id'] for x in es['buttons']] == ['empty-add-btn', 'empty-demo-btn'] and es['hint'] is None,
              f'no Drive button or hint while connected ({es and es["buttons"]}, {es and es["hint"]})')
        focused = pg.evaluate('document.activeElement && document.activeElement.id')
        check(focused == 'empty-add-btn', f'focus moves from the hidden Drive button to "Lokal starten" ({focused})')
        pg.reload(wait_until='load')
        pg.wait_for_function("document.getElementById('sync-status-label').textContent !== ''")
        pg.wait_for_timeout(200)
        check(badge(pg)['label'] == 'Drive aktiv', f'valid token after the reload ({badge(pg)})')
        es = empty_state(pg)
        check(es and 'empty-drive-btn' not in [x['id'] for x in es['buttons']], 'no Drive button with a valid token at startup')
        # A stale button (hidden, clicked anyway): one sync, no sign-in.
        uploads_before = len(uploads(log))
        pg.evaluate("document.getElementById('empty-drive-btn').click()")
        check(poll(pg, lambda: len(uploads(log)) > uploads_before), 'a stale tap while connected syncs')
        wait_label(pg, 'Synchronisiert')
        pg.wait_for_timeout(300)
        check(len(uploads(log)) == uploads_before + 1, f'exactly one sync ({uploads(log)[uploads_before:]})')
        check(gis(pg)['requests'] == [], f'no requestAccessToken while connected ({gis(pg)["requests"]})')
        open_settings(pg)
        pg.click('#btn-gdrive-disconnect')
        close_settings(pg)
        es = empty_state(pg)
        check(es and [x['id'] for x in es['buttons']] == ['empty-add-btn', 'empty-drive-btn', 'empty-demo-btn']
              and es['hint'] == EMPTY_HINT, f'Drive button back after "Trennen" ({es and es["buttons"]})')
        ctx.close()

        print('29b. a 401 while the empty state shows brings the Drive button back')
        ctx, pg, log = open_page(b, status_override=401, local={
            SETTINGS_KEY: {'googleClientId': 'test-client.example', 'autoSync': False, 'driveAccountHint': HINT},
            TOKEN_KEY: valid_token()})
        check(badge(pg)['label'] == 'Drive aktiv' and drive_controls(pg) == 0, 'no Drive button with a valid token')
        pg.click('#btn-sync-status')
        wait_label(pg, 'Neu verbinden')
        check(is_reconnect(badge(pg)), f'badge reconnect after the 401 ({badge(pg)})')
        check(drive_controls(pg) == 2, f'Drive button and hint back ({drive_controls(pg)})')
        check(not gis(pg)['requests'], 'no sign-in without a tap')
        ctx.close()

        print('30. preset Client ID: used when nothing is entered, never stored or exported; an entered ID wins')
        ctx, pg, log = open_page(b, preset=FAKE_PRESET, local={SETTINGS_KEY: {'autoSync': False}})
        check(badge(pg)['label'] == 'Drive getrennt', f'badge with a preset ({badge(pg)})')
        open_settings(pg)
        check(pg.input_value('#setting-client-id') == '', 'Client ID field stays empty')
        check(pg.get_attribute('#setting-client-id', 'placeholder') == PRESET_PLACEHOLDER,
              f'placeholder ({pg.get_attribute("#setting-client-id", "placeholder")})')
        check(pg.text_content('#gdrive-status-detail') == PRESET_STATUS, f'status ({pg.text_content("#gdrive-status-detail")})')
        import_code({'googleClientId': '', 'geminiApiKey': 'k-30', 'geminiModel': 'gemini-3.6-flash'})
        check(pg.text_content('#config-code-result') == f'✓ {NEXT_STEP}',
              f'import names the next step with a preset ({pg.text_content("#config-code-result")})')
        check(ls(pg, SETTINGS_KEY).get('googleClientId', '') == '' and ls(pg, SETTINGS_KEY).get('geminiApiKey') == 'k-30',
              'key imported, no Client ID stored')
        close_settings(pg)
        pg.click('#empty-drive-btn')
        wait_label(pg, 'Synchronisiert')
        g = gis(pg)
        check([i['client_id'] for i in g['init']] == [FAKE_PRESET], f'sign-in with the preset ({g["init"]})')
        check(g['requests'] == [{'prompt': ''}] and tapped_synchronously(pg), f'one sign-in from the tap ({g["requests"]})')
        check(pg.locator('.media-card').count() == 2 and not conflict_open(pg), 'Drive catalog pulled without a dialog')
        check(ls(pg, SETTINGS_KEY).get('googleClientId', '') == '', f'settings keep no Client ID ({ls(pg, SETTINGS_KEY)})')
        check(FAKE_PRESET not in all_local_storage(pg), 'preset not in localStorage')
        cfg = copy_config_code(pg)
        check(cfg.get('googleClientId') == '' and FAKE_PRESET not in json.dumps(cfg), f'Konfig-Code without the preset ({cfg})')
        check(pg.input_value('#setting-client-id') == '' and ls(pg, SETTINGS_KEY).get('googleClientId', '') == '',
              'copying the Konfig-Code stores no Client ID')
        check(FAKE_PRESET not in all_local_storage(pg), 'preset still not in localStorage')
        exported = export_json(pg)
        check('"items"' in exported and FAKE_PRESET not in exported, 'JSON export without the preset')
        ctx.close()

        print('30b. preset and an entered Client ID: the entered one is used')
        ctx, pg, log = open_page(b, preset=FAKE_PRESET, local={SETTINGS_KEY: {'googleClientId': FAKE_ENTERED, 'autoSync': False}})
        open_settings(pg)
        check(pg.input_value('#setting-client-id') == FAKE_ENTERED, 'field shows the entered ID')
        check(pg.get_attribute('#setting-client-id', 'placeholder') != PRESET_PLACEHOLDER, 'normal placeholder')
        check(pg.text_content('#gdrive-status-detail') == 'Client-ID gespeichert, aktuell nicht verbunden.',
              f'status ({pg.text_content("#gdrive-status-detail")})')
        import_code({'googleClientId': '', 'geminiApiKey': 'k-30b', 'geminiModel': 'gemini-3.6-flash'})
        s30 = ls(pg, SETTINGS_KEY)
        check(s30.get('googleClientId') == FAKE_ENTERED and s30.get('geminiApiKey') == 'k-30b',
              f'a Konfig-Code without a Client ID keeps the entered one ({s30.get("googleClientId")})')
        check(pg.input_value('#setting-client-id') == FAKE_ENTERED, 'field still shows the entered ID')
        check(pg.text_content('#config-code-result') == f'✓ {NEXT_STEP}', f'next step named ({pg.text_content("#config-code-result")})')
        close_settings(pg)
        pg.click('#empty-drive-btn')
        wait_label(pg, 'Synchronisiert')
        check([i['client_id'] for i in gis(pg)['init']] == [FAKE_ENTERED], f'entered ID wins ({gis(pg)["init"]})')
        ctx.close()

        print('30c. preset, expired token: badge "Neu verbinden", the tap reconnects with the hint')
        preset_linked = {k: v for k, v in CONNECTED_SETTINGS.items() if k != 'googleClientId'}
        ctx, pg, log = open_page(b, preset=FAKE_PRESET, local={SETTINGS_KEY: preset_linked, TOKEN_KEY: EXPIRED})
        check(is_reconnect(badge(pg)), f'badge reconnect/warn ({badge(pg)})')
        pg.click('#btn-sync-status')
        wait_label(pg, 'Synchronisiert')
        g = gis(pg)
        check(g['requests'] == [{'prompt': '', 'login_hint': HINT}] and [i['client_id'] for i in g['init']] == [FAKE_PRESET],
              f'reconnect with the preset and the hint ({g["requests"]}, {g["init"]})')
        ctx.close()

        print('31. expired token and an empty catalog: the empty-state button reconnects with login_hint')
        ctx, pg, log = open_page(b, local={SETTINGS_KEY: CONNECTED_SETTINGS, TOKEN_KEY: EXPIRED})
        check(is_reconnect(badge(pg)), f'badge reconnect/warn ({badge(pg)})')
        check(pg.locator('#empty-drive-btn').is_visible(), 'Drive button shown')
        pg.click('#empty-drive-btn')
        wait_label(pg, 'Synchronisiert')
        check(gis(pg)['requests'] == [{'prompt': '', 'login_hint': HINT}] and tapped_synchronously(pg),
              f'reconnect like the badge ({gis(pg)["requests"]})')
        check(pg.locator('.media-card').count() == 2 and not conflict_open(pg), 'Drive catalog pulled without a dialog')
        check(not settings_open(pg), 'Settings did not open')
        ctx.close()

        print('32. a second tap while the sign-in is still running starts nothing')
        ctx, pg, log = open_page(b, gis_mode='pending', local={SETTINGS_KEY: {'googleClientId': 'test-client.example', 'autoSync': False}})
        pg.click('#empty-drive-btn')
        pg.click('#empty-drive-btn')
        pg.wait_for_timeout(200)
        check(len(gis(pg)['requests']) == 1 and not log, f'popup pending: one sign-in, no request ({gis(pg)["requests"]})')
        ctx.close()
        held = []
        ctx, pg, log = open_page(b, held=held, hold_if=lambda m, u, body: '/drive/v3/about' in u,
                                 local={SETTINGS_KEY: {'googleClientId': 'test-client.example', 'autoSync': False}})
        pg.click('#empty-drive-btn')
        check(poll(pg, lambda: len(held) == 1), 'token granted, account email pending')
        check(pg.evaluate('JSON.parse(localStorage.getItem("plattenregal_gdrive_token") || "null")') is not None, 'token stored')
        pg.click('#empty-drive-btn')
        pg.wait_for_timeout(300)
        check(not log and len(gis(pg)['requests']) == 1, f'second tap: no sign-in, no sync before the hint is stored ({log})')
        for answer in held:
            answer()
        wait_label(pg, 'Synchronisiert')
        pg.wait_for_timeout(300)
        downloads = [u for m, u, _ in log if 'alt=media' in u]
        check(len(downloads) == 1 and pg.locator('.media-card').count() == 2, f'exactly one sync pulled the catalog ({downloads})')
        check(toast_texts(pg).count(PULL_TOAST) == 1, f'one pull toast ({toast_texts(pg)})')
        ctx.close()

        print('33. the token expires while the empty state stays open: Drive button and "Neu verbinden" come back')
        ctx, pg, log = open_page(b, clock=True, local={SETTINGS_KEY: CONNECTED_SETTINGS, TOKEN_KEY: valid_token(seconds=45)})
        check(badge(pg)['label'] == 'Drive aktiv' and drive_controls(pg) == 0, f'connected, no Drive button ({badge(pg)})')
        pg.clock.run_for(30000)
        check(badge(pg)['label'] == 'Drive aktiv' and drive_controls(pg) == 0, f'unchanged before the expiry ({badge(pg)})')
        pg.clock.run_for(20000)  # past the token's expiresAt
        poll_label(pg, 'Neu verbinden')
        check(is_reconnect(badge(pg)), f'badge reconnect/warn after the expiry ({badge(pg)})')
        check(drive_controls(pg) == 2, f'Drive button and hint back ({drive_controls(pg)})')
        check(not gis(pg)['requests'] and not log, f'no sign-in and no Drive request without a tap ({gis(pg)["requests"]})')
        pg.click('#empty-drive-btn')
        poll_label(pg, 'Synchronisiert')
        check(gis(pg)['requests'] == [{'prompt': '', 'login_hint': HINT}], f'the tap reconnects with the hint ({gis(pg)["requests"]})')
        check(pg.locator('.media-card').count() == 2, 'connected again, Drive catalog pulled')
        ctx.close()

        print('34. the token expires while a sync request is held; the request then succeeds: "Neu verbinden"')
        # Synced baseline and an empty local catalog: a manual sync is one metadata request and a no-op.
        synced_empty_34 = {'schemaVersion': 2, 'updatedAt': '2026-12-01T09:00:00.000Z', 'revision': 1, 'items': []}
        held = []
        ctx, pg, log = open_page(b, clock=True, held=held,
                                 hold_if=lambda m, u, body: urlparse(u).path == '/drive/v3/files/file-1' and not held,
                                 local={SETTINGS_KEY: {**CONNECTED_SETTINGS, 'lastSyncedLocalUpdatedAt': synced_empty_34['updatedAt']},
                                        TOKEN_KEY: valid_token(seconds=45), CATALOG_KEY: synced_empty_34})
        check(badge(pg)['label'] == 'Drive aktiv' and drive_controls(pg) == 0, f'connected ({badge(pg)})')
        pg.clock.run_for(30000)  # 15 s left: the request's 20 s deadline outlasts the token
        pg.click('#btn-sync-status')
        check(poll(pg, lambda: len(held) == 1), 'metadata request held')
        pg.clock.run_for(17000)  # past the token's expiresAt, before the request's deadline
        pg.wait_for_timeout(100)
        check(badge(pg)['label'] in ('Prüfe Drive…', 'Synchronisiere…'), f'the running sync keeps its badge ({badge(pg)})')
        for answer in held:
            answer()
        check(poll(pg, lambda: len(log) == 1), 'held request answered with success')
        check(wait_toast(pg, 'Bereits auf dem neuesten Stand.', timeout=3000), f'the sync result is still reported ({toast_texts(pg)})')
        poll_label(pg, 'Neu verbinden')
        check(is_reconnect(badge(pg)), f'final badge from the token state ({badge(pg)})')
        check(drive_controls(pg) == 2, f'Drive button and hint visible ({drive_controls(pg)})')
        check(not gis(pg)['requests'], f'no requestAccessToken without a tap ({gis(pg)["requests"]})')
        ctx.close()

        # Help guides (issue #25): static texts in index.html (#help-modal), opened by the "?" buttons.
        HELP_GEMINI = 'Hilfe: Gemini API-Key erstellen'
        HELP_CLIENT_ID = 'Hilfe: Google Client-ID einrichten'

        def help_state(pg):
            return pg.evaluate("""() => {
              const d = document.getElementById('help-modal');
              const shown = (id) => { const el = document.getElementById(id); return Boolean(el && el.offsetParent !== null); };
              return {
                open: d.open,
                gemini: shown('help-gemini'),
                clientId: shown('help-client-id'),
                presetNote: shown('help-client-id-preset'),
                presetConnect: shown('help-client-id-preset-connect'),
                focus: document.activeElement?.id || null,
              };
            }""")

        def track_requests(pg):
            seen = []
            pg.on('request', lambda r: seen.append(r.url))
            return seen

        print('35. help guides: "?" buttons with names, each opens its guide, Escape closes only the help')
        ctx, pg, log = open_page(b, local={SETTINGS_KEY: {'autoSync': False}})
        open_settings(pg)
        gemini_btn = pg.get_by_role('button', name=HELP_GEMINI, exact=True)
        client_btn = pg.get_by_role('button', name=HELP_CLIENT_ID, exact=True)
        check(gemini_btn.count() == 1 and client_btn.count() == 1, 'both "?" buttons have their accessible names')
        check(pg.get_attribute('#btn-help-gemini', 'aria-haspopup') == 'dialog'
              and pg.get_attribute('#btn-help-client-id', 'aria-haspopup') == 'dialog', 'buttons announce a dialog')
        # The buttons sit outside the field labels: the inputs keep their own names.
        check(pg.get_by_label('Gemini API-Key', exact=True).get_attribute('id') == 'setting-gemini-key',
              'Gemini key input named by its label only')
        check(pg.get_by_label('Google OAuth Client-ID (Webanwendung)', exact=True).get_attribute('id') == 'setting-client-id',
              'Client ID input named by its label only')
        check(help_state(pg)['open'] is False, 'help closed at first')
        seen = track_requests(pg)
        gemini_btn.click()
        hs = help_state(pg)
        check(hs['open'] and hs['gemini'] and not hs['clientId'], f'Gemini guide shown alone ({hs})')
        check(pg.get_by_role('dialog', name='Gemini API-Key erstellen', exact=True).count() == 1, 'dialog named after the Gemini guide')
        check(settings_open(pg), 'Settings stays open below')
        details = pg.locator('#help-gemini details')
        check(details.count() == 1 and pg.evaluate("!document.querySelector('#help-gemini details').open"),
              'fold-out for the safer key exists, closed')
        pg.click('#help-gemini details > summary')
        check(pg.evaluate("document.querySelector('#help-gemini details').open"), 'fold-out opens on tap')
        check('Websites' in pg.text_content('#help-gemini details'), 'fold-out names the website restriction')
        pg.locator('#help-gemini details').scroll_into_view_if_needed()
        pg.keyboard.press('Escape')
        pg.wait_for_timeout(100)
        hs = help_state(pg)
        check(not hs['open'] and settings_open(pg), f'Escape closes only the help ({hs})')
        check(hs['focus'] == 'btn-help-gemini', f'focus back on the "?" button ({hs["focus"]})')
        client_btn.click()
        hs = help_state(pg)
        check(hs['open'] and hs['clientId'] and not hs['gemini'], f'Client ID guide shown alone ({hs})')
        check(pg.get_by_role('dialog', name='Google Drive einrichten (Client-ID)', exact=True).count() == 1,
              'dialog named after the Client ID guide')
        check(not hs['presetNote'], 'no preset note without a preset')
        check(pg.evaluate("document.querySelector('#help-modal .modal-body').scrollTop") == 0,
              'the guide starts at the top after the scrolled fold-out')
        links = pg.evaluate("""() => [...document.querySelectorAll('#help-modal a')].map((a) => ({
          href: a.getAttribute('href'), target: a.target, rel: a.rel }))""")
        check(len(links) >= 4 and all(l['href'].startswith('https://') and l['target'] == '_blank'
                                      and set(l['rel'].split()) >= {'noopener', 'noreferrer'} for l in links),
              f'every guide link is https, opens a new tab with noopener noreferrer ({links})')
        pg.click('#help-modal .modal-close')
        pg.wait_for_timeout(100)
        hs = help_state(pg)
        check(not hs['open'] and settings_open(pg) and hs['focus'] == 'btn-help-client-id',
              f'"✕" closes the help, focus back on its button ({hs})')
        gemini_btn.click()
        pg.click('#help-modal .modal-footer [data-close-modal="help-modal"]')
        pg.wait_for_timeout(100)
        hs = help_state(pg)
        check(not hs['open'] and settings_open(pg) and hs['focus'] == 'btn-help-gemini',
              f'footer "Schließen" closes the help, focus back on its button ({hs})')
        origins = pg.locator('#help-modal .help-origin').all_text_contents()
        check(len(origins) == 3 and set(origins) == {base}, f'Cloud Console origins are this app\'s origin ({origins})')
        check(base in pg.text_content('#help-client-id'), 'own Client ID: the JavaScript origin is named')
        redirects = pg.locator('#help-modal .help-redirect-uri').all_text_contents()
        check(redirects == [f'{base}/'], f'own Client ID: the redirect URI is this app\'s directory ({redirects})')
        check(not seen and not log, f'opening the guides sends no request ({seen})')
        check(len(ctx.pages) == 1, 'no tab opened without a tap on a link')
        check('README' not in pg.text_content('#gdrive-status-detail'),
              f'status points to the "?" ({pg.text_content("#gdrive-status-detail")})')
        ctx.close()

        print('35b. help guide with a preset Client ID: the note says nothing needs to be entered')
        ctx, pg, log = open_page(b, preset=FAKE_PRESET, local={SETTINGS_KEY: {'autoSync': False}})
        open_settings(pg)
        pg.click('#btn-help-client-id')
        hs = help_state(pg)
        check(hs['open'] and hs['clientId'] and hs['presetNote'] and hs['presetConnect'],
              f'preset note shown, with the tap on "Mit Google verbinden" ({hs})')
        check(FAKE_PRESET not in pg.text_content('#help-modal'), 'the preset value itself is not shown')
        pg.keyboard.press('Escape')
        ctx.close()
        ctx, pg, log = open_page(b, preset=FAKE_PRESET, local={SETTINGS_KEY: {'googleClientId': FAKE_ENTERED, 'autoSync': False}})
        open_settings(pg)
        pg.click('#btn-help-client-id')
        check(not help_state(pg)['presetNote'], 'no preset note when a Client ID is entered')
        ctx.close()
        preset_connected = {k: v for k, v in CONNECTED_SETTINGS.items() if k != 'googleClientId'}
        ctx, pg, log = open_page(b, preset=FAKE_PRESET, local={SETTINGS_KEY: preset_connected, TOKEN_KEY: valid_token()})
        open_settings(pg)
        check(pg.text_content('#btn-gdrive-connect') == 'Neu anmelden', 'connected: the button reads "Neu anmelden"')
        pg.click('#btn-help-client-id')
        hs = help_state(pg)
        check(hs['presetNote'] and not hs['presetConnect'],
              f'connected with the preset: note without the "Mit Google verbinden" step ({hs})')
        ctx.close()

        print('35c. the help is no editor dialog: a sync started meanwhile pulls')
        ctx, pg, log = open_page(b, local={SETTINGS_KEY: CONNECTED_SETTINGS, TOKEN_KEY: valid_token()})
        open_settings(pg)
        pg.click('#btn-help-gemini')
        pg.evaluate("document.getElementById('btn-gdrive-sync-now').click()")  # the help makes Settings inert
        wait_label(pg, 'Synchronisiert')
        check(pg.locator('.media-card').count() == 2 and not conflict_open(pg), 'Drive catalog pulled while the help is open')
        check(help_state(pg)['open'] and settings_open(pg), 'help and Settings stay open')
        ctx.close()

        # --- Automatic reconnect by redirect (issue #30, CLAUDE.md invariant 6) ---
        ARMED = {**CONNECTED_SETTINGS, 'driveAutoReconnect': armed_marker()}
        ARMED_AUTO = {**AUTO_SYNC, 'driveAutoReconnect': armed_marker()}
        TRIP_KEYS = {'client_id', 'redirect_uri', 'response_type', 'scope', 'state', 'prompt', 'login_hint'}
        CONNECTING = 'Verbinde…'

        def back_from_google(pg):
            """The app document at the redirect URI has loaded and rendered after a trip."""
            pg.wait_for_url(lambda u: u.split('#')[0] == f'{base}/')
            pg.wait_for_load_state('load')
            pg.wait_for_function("document.getElementById('sync-status-label')?.textContent !== ''")

        def reopen(pg):
            """The user opens the app again (a new page load at the start URL)."""
            pg.goto(f'{base}/index.html', wait_until='load')
            wait_started(pg)

        def no_trip(pg, g, trips=0):
            """No trip started: a starting one shows "Verbinde…" in the same task (startup or resume)."""
            return (pg.url.startswith(base) and badge(pg)['label'] != CONNECTING
                    and len(g.trips) == trips and g.probes == trips)

        def resume(pg):
            """A return to the foreground; returns the badge right after it, in the same task."""
            return pg.evaluate("""() => { document.dispatchEvent(new Event('visibilitychange'));
              return document.getElementById('sync-status-label').textContent; }""")

        def marker(pg):
            return (ls(pg, SETTINGS_KEY) or {}).get('driveAutoReconnect')

        def patch_marker(pg, **fields):
            pg.evaluate("""([key, fields]) => {
              const s = JSON.parse(localStorage.getItem(key));
              s.driveAutoReconnect = { ...s.driveAutoReconnect, ...fields };
              localStorage.setItem(key, JSON.stringify(s)); }""", [SETTINGS_KEY, fields])

        def expire_stored_token(pg):
            pg.evaluate(f"localStorage.setItem({json.dumps(TOKEN_KEY)}, {json.dumps(json.dumps(EXPIRED))})")

        def address(pg):
            return pg.evaluate("({ href: location.href, hash: location.hash, length: history.length })")

        def tap_badge_and_sync(pg):
            pg.click('#btn-sync-status')
            wait_label(pg, 'Synchronisiert')

        print('36. armed, expired token: the startup trip reconnects without a tap and syncs')
        g = FakeGoogle(probe='hold')
        ctx, pg, log = open_page(b, local={SETTINGS_KEY: ARMED_AUTO, TOKEN_KEY: EXPIRED}, google=g)
        check(poll(pg, lambda: g.probes == 1), f'reachability probe before leaving ({g.probes})')
        bd = badge(pg)
        check(bd['label'] == CONNECTING and 'sync-busy' in bd['cls'], f'badge "Verbinde…" during the probe ({bd})')
        check(g.trips == [], 'no trip before the probe answers')
        history_before = pg.evaluate('history.length')
        g.release_probe()
        check(poll(pg, lambda: len(g.trips) == 1), 'one trip to Google')
        back_from_google(pg)
        wait_label(pg, 'Synchronisiert')
        q = g.trips[0]
        check(set(q) == TRIP_KEYS and q['client_id'] == 'test-client.example' and q['redirect_uri'] == f'{base}/'
              and q['response_type'] == 'token' and q['scope'] == DRIVE_SCOPE and q['prompt'] == 'none'
              and q['login_hint'] == HINT and re.fullmatch(r'[0-9a-f]{32}', q['state']), f'exact OAuth request ({q})')
        bd = badge(pg)
        check(bd['label'] == 'Synchronisiert' and 'sync-ok' in bd['cls'], f'connected and synced ({bd})')
        check(pg.locator('.media-card').count() == 2 and not conflict_open(pg), 'Drive catalog pulled without a dialog')
        adr = address(pg)
        check(adr['href'] == f'{base}/' and adr['hash'] == '', f'the answer is gone from the address ({adr["href"]})')
        check(adr['length'] == history_before, f'no extra history entry ({adr["length"]}, before {history_before})')
        check(ls(pg, TOKEN_KEY)['accessToken'] == 'tok-redirect', 'the token is stored in the token key')
        check(log.tokens and all(t == 'Bearer tok-redirect' for t in log.tokens), 'Drive requests use the redirect token')
        check('tok-redirect' not in json.dumps(ls(pg, SETTINGS_KEY)) and 'tok-redirect' not in json.dumps(ls(pg, CATALOG_KEY)),
              'the token is in neither the settings nor the catalog')
        check(gis(pg)['requests'] == [], 'no requestAccessToken call')
        m = marker(pg)
        check(m == {**armed_marker(), 'lastTripAt': m['lastTripAt']} and m['lastTripAt'] > 0,
              f'armed again, trip time kept, nothing pending ({m})')
        check(q['state'] not in all_local_storage(pg), 'the state is used up')
        check(not pg.evaluate('document.body.inert'), 'the returned page is not inert')
        cfg = copy_config_code(pg)
        check('tok-redirect' not in json.dumps(cfg) and 'driveAutoReconnect' not in cfg, f'Konfig-Code without token or marker ({cfg})')
        close_settings(pg)
        check(resume(pg) != CONNECTING and len(g.trips) == 1, 'no second trip')
        replay = urlencode({'access_token': 'tok-replay', 'token_type': 'Bearer', 'expires_in': '3599',
                            'scope': DRIVE_SCOPE, 'state': q['state']})
        pg.goto(f'{base}/index.html#{replay}', wait_until='load')
        pg.wait_for_function("document.getElementById('sync-status-label').textContent !== ''")
        check(ls(pg, TOKEN_KEY)['accessToken'] == 'tok-redirect', 'a replayed answer is not adopted (single use)')
        check(address(pg)['hash'] == '', 'the replayed answer is removed from the address too')
        check(not any('tok-' in line for line in console_log), 'no token in the console')
        ctx.close()

        print('37. each error answer: badge "Neu verbinden", no second trip; blocking ones wait for a tap')
        # 'narrow': a token without drive.file (granular consent) needs a tap like the blocking codes.
        for code in ['login_required', 'interaction_required', 'consent_required', 'access_denied', 'narrow',
                     'temporarily_unavailable']:
            blocking = code != 'temporarily_unavailable'
            g = FakeGoogle(mode='narrow' if code == 'narrow' else f'error:{code}')
            ctx, pg, log = open_page(b, local={SETTINGS_KEY: ARMED, TOKEN_KEY: EXPIRED}, google=g)
            check(poll(pg, lambda: len(g.trips) == 1), f'{code}: trip')
            back_from_google(pg)
            bd = badge(pg)
            check(is_reconnect(bd) and pg.locator('.toast').count() == 0, f'{code}: badge reconnect, no toast ({bd})')
            check(address(pg)['hash'] == '' and ls(pg, TOKEN_KEY) is None, f'{code}: address cleared, no token')
            m = marker(pg)
            check(m['blocked'] == blocking and m['strikes'] == 0 and m['pending'] is None, f'{code}: marker ({m})')
            check(resume(pg) != CONNECTING and len(g.trips) == 1, f'{code}: no second trip in this session')
            g.mode = 'grant'
            patch_marker(pg, lastTripAt=0)  # the next opening, five minutes later
            reopen(pg)
            if blocking:
                check(no_trip(pg, g, trips=1), f'{code}: no trip on the next opening either')
                tap_badge_and_sync(pg)
                gr = gis(pg)['requests']
                check(gr == [{'prompt': '', 'login_hint': HINT}], f'{code}: the tap reconnects by popup ({gr})')
                check(marker(pg)['blocked'] is False, f'{code}: a successful tap arms it again ({marker(pg)})')
            else:
                check(poll(pg, lambda: len(g.trips) == 2), f'{code}: session only, the next opening tries again')
                back_from_google(pg)
                wait_label(pg, 'Drive aktiv')
                check(badge(pg)['label'] == 'Drive aktiv', f'{code}: then connected ({badge(pg)})')
            ctx.close()

        print('38. a stranded trip: no trip on the next opening until a tap; after two in a row a tap does not re-arm')
        g = FakeGoogle(mode='strand')
        ctx, pg, log = open_page(b, local={SETTINGS_KEY: ARMED, TOKEN_KEY: EXPIRED}, google=g)
        check(poll(pg, lambda: len(g.trips) == 1), 'trip')
        pg.wait_for_url(lambda u: u.startswith('https://accounts.google.com/'))
        reopen(pg)
        check(no_trip(pg, g, trips=1), 'the stranded trip does not repeat on the next opening')
        check(is_reconnect(badge(pg)), f'badge reconnect ({badge(pg)})')
        m = marker(pg)
        check(m['strikes'] == 1 and m['blocked'] and m['pending'] is None, f'one unreturned trip, off ({m})')
        reopen(pg)
        check(no_trip(pg, g, trips=1), 'still no trip on a later opening')
        tap_badge_and_sync(pg)
        m = marker(pg)
        check(m['strikes'] == 1 and not m['blocked'], f'the tap re-arms; the count stays ({m})')
        expire_stored_token(pg)
        patch_marker(pg, lastTripAt=0)
        reopen(pg)
        check(poll(pg, lambda: len(g.trips) == 2), 'armed again: the next opening tries')
        pg.wait_for_url(lambda u: u.startswith('https://accounts.google.com/'))
        reopen(pg)
        m = marker(pg)
        check(m['strikes'] == 2 and m['blocked'], f'two unreturned trips in a row ({m})')
        tap_badge_and_sync(pg)
        m = marker(pg)
        check(m['strikes'] == 2 and not m['blocked'], f'the tap succeeds, the count stays at two ({m})')
        expire_stored_token(pg)
        patch_marker(pg, lastTripAt=0)
        reopen(pg)
        check(no_trip(pg, g, trips=2), f'after two in a row a tap does not re-arm ({len(g.trips)})')
        open_settings(pg)
        pg.click('#btn-gdrive-disconnect')
        check(marker(pg) is None, '"Trennen" clears the marker')
        pg.click('#btn-gdrive-connect')
        wait_label(pg, 'Synchronisiert')
        check(marker(pg) == armed_marker(), f'"Trennen" plus connect arms afresh ({marker(pg)})')
        close_settings(pg)
        expire_stored_token(pg)
        g.mode = 'grant'
        reopen(pg)
        check(poll(pg, lambda: len(g.trips) == 3), 'the next opening reconnects automatically')
        back_from_google(pg)
        wait_label(pg, 'Drive aktiv')
        check(badge(pg)['label'] == 'Drive aktiv', f'connected ({badge(pg)})')
        ctx.close()

        print('39. a return to the app: no trip while a dialog is open, a text field has the focus, offline or the probe fails')
        g = FakeGoogle()
        auth_fail = [False]
        ctx, pg, log = open_page(b, local={SETTINGS_KEY: ARMED, TOKEN_KEY: valid_token()}, google=g, auth_fail=auth_fail)
        check(no_trip(pg, g) and badge(pg)['label'] == 'Drive aktiv', 'connected: no trip at startup')
        auth_fail[0] = True
        pg.click('#btn-sync-status')  # Google rejects the token: it is dropped
        wait_label(pg, 'Neu verbinden')
        auth_fail[0] = False
        open_settings(pg)
        check(resume(pg) != CONNECTING and no_trip(pg, g), 'no trip while a dialog is open')
        close_settings(pg)
        pg.focus('#search-input')
        check(resume(pg) != CONNECTING and no_trip(pg, g), 'no trip while the search field has the focus')
        pg.evaluate('document.activeElement.blur(); window.__online = false')
        check(resume(pg) != CONNECTING and no_trip(pg, g), 'no trip while offline')
        pg.evaluate('window.__online = true')
        g.probe = 'fail'
        check(resume(pg) == CONNECTING, 'online again: the probe starts')
        poll_label(pg, 'Neu verbinden')
        m = marker(pg)
        check(g.probes == 1 and g.trips == [] and m['lastTripAt'] == 0 and m['pending'] is None,
              f'probe failed: no trip, nothing spent ({m})')
        check(is_reconnect(badge(pg)), f'badge back to reconnect ({badge(pg)})')
        g.probe = 'ok'
        resume(pg)
        check(poll(pg, lambda: len(g.trips) == 1), 'the next return trips')
        back_from_google(pg)
        wait_label(pg, 'Drive aktiv')
        check(badge(pg)['label'] == 'Drive aktiv' and ls(pg, TOKEN_KEY)['accessToken'] == 'tok-redirect', 'reconnected')
        ctx.close()

        print('39b. the token expires while the app stays open; the return to the app trips (fake clock)')
        g = FakeGoogle()
        ctx, pg, log = open_page(b, local={SETTINGS_KEY: ARMED, TOKEN_KEY: valid_token(seconds=40)}, google=g, clock=True)
        check(badge(pg)['label'] == 'Drive aktiv' and no_trip(pg, g), 'connected, no trip')
        pg.clock.run_for(45 * 1000)
        poll_label(pg, 'Neu verbinden')
        check(is_reconnect(badge(pg)) and no_trip(pg, g), 'expired: "Neu verbinden", the expiry itself does not trip')
        check(resume(pg) == CONNECTING, 'the return to the app starts a trip')
        check(poll(pg, lambda: len(g.trips) == 1), 'trip')
        back_from_google(pg)
        poll_label(pg, 'Drive aktiv')
        check(badge(pg)['label'] == 'Drive aktiv', f'reconnected ({badge(pg)})')
        ctx.close()

        print('39c. a Drive request still runs when the token expires: no trip until it ends (fake clock)')
        g = FakeGoogle()
        held, holds = [], [1]

        def hold_first_meta(method, url, body):
            if urlparse(url).path == '/drive/v3/files/file-1' and holds[0] > 0:
                holds[0] -= 1
                return True
            return False
        ctx, pg, log = open_page(b, local={SETTINGS_KEY: ARMED, TOKEN_KEY: valid_token(seconds=40)}, google=g, clock=True,
                                 held=held, hold_if=hold_first_meta)
        pg.clock.run_for(25 * 1000)  # 15 s left on the token; the metadata deadline is 20 s
        pg.click('#btn-sync-status')
        check(poll(pg, lambda: len(held) == 1), 'a Drive request is held')
        pg.clock.run_for(17 * 1000)  # the token has expired, the request still runs
        label_after = resume(pg)
        check(label_after != CONNECTING and no_trip(pg, g), f'no trip while the request runs ({label_after})')
        held.pop()()
        poll_label(pg, 'Neu verbinden')
        check(is_reconnect(badge(pg)), f'the sync ends without a token ({badge(pg)})')
        check(resume(pg) == CONNECTING, 'afterwards the return to the app trips')
        ctx.close()

        print('40. "Trennen" disarms: no trip afterwards')
        g = FakeGoogle()
        ctx, pg, log = open_page(b, local={SETTINGS_KEY: ARMED, TOKEN_KEY: valid_token()}, google=g)
        open_settings(pg)
        pg.click('#btn-gdrive-disconnect')
        check(marker(pg) is None, 'marker cleared')
        close_settings(pg)
        reopen(pg)
        check(no_trip(pg, g), 'no trip after "Trennen"')
        ctx.close()

        print('41. a changed Client ID disarms; the preset Client ID trips without being stored')
        g = FakeGoogle()
        other = {**ARMED, 'googleClientId': 'other-client.example'}
        ctx, pg, log = open_page(b, local={SETTINGS_KEY: other, TOKEN_KEY: EXPIRED}, google=g)
        check(no_trip(pg, g) and is_reconnect(badge(pg)), 'Client ID changed: no trip')
        ctx.close()
        g = FakeGoogle()
        preset_armed = {**{k: v for k, v in ARMED.items() if k != 'googleClientId'},
                        'driveAutoReconnect': armed_marker(FAKE_PRESET)}
        ctx, pg, log = open_page(b, preset=FAKE_PRESET, local={SETTINGS_KEY: preset_armed, TOKEN_KEY: EXPIRED}, google=g)
        check(poll(pg, lambda: len(g.trips) == 1) and g.trips[0]['client_id'] == FAKE_PRESET, 'trip with the preset Client ID')
        back_from_google(pg)
        wait_label(pg, 'Drive aktiv')
        check(badge(pg)['label'] == 'Drive aktiv', f'connected ({badge(pg)})')
        check(FAKE_PRESET not in all_local_storage(pg), 'the preset is not in localStorage')
        ctx.close()

        print('42. an answer with another state, or without a pending trip, is ignored and removed from the address')
        g = FakeGoogle(mode='wrong-state')
        ctx, pg, log = open_page(b, local={SETTINGS_KEY: ARMED, TOKEN_KEY: EXPIRED}, google=g)
        check(poll(pg, lambda: len(g.trips) == 1), 'trip')
        back_from_google(pg)
        check(ls(pg, TOKEN_KEY) is None and address(pg)['hash'] == '' and is_reconnect(badge(pg)),
              f'token not adopted, address cleared ({badge(pg)})')
        m = marker(pg)
        check(m['strikes'] == 1 and m['blocked'] and m['pending'] is None, f'counted as unreturned ({m})')
        check(resume(pg) != CONNECTING and len(g.trips) == 1 and not log, 'no second trip, no Drive request')
        ctx.close()
        g = FakeGoogle()
        ctx, pg, log = open_page(b, local={SETTINGS_KEY: CONNECTED_SETTINGS, TOKEN_KEY: EXPIRED}, google=g)
        # Another path than the current one each time: a fragment change alone would not load the page.
        for path, frag in [('/', urlencode({'access_token': 'tok-foreign', 'token_type': 'Bearer', 'expires_in': '3599',
                                            'scope': DRIVE_SCOPE, 'state': 'b' * 32})),
                           ('/index.html', urlencode({'error': 'login_required', 'state': 'b' * 32}))]:
            pg.goto(f'{base}{path}#{frag}', wait_until='load')
            pg.wait_for_function("document.getElementById('sync-status-label').textContent !== ''")
            check(ls(pg, TOKEN_KEY) is None and address(pg)['hash'] == '' and is_reconnect(badge(pg))
                  and marker(pg) is None, f'no pending trip: ignored ({frag[:20]}…)')
        check(no_trip(pg, g) and not log, 'no trip, no Drive request')
        ctx.close()

        print('43. the trip returns a token for another account: dropped, no account switch')
        g = FakeGoogle()
        ctx, pg, log = open_page(b, local={SETTINGS_KEY: ARMED_AUTO, TOKEN_KEY: EXPIRED}, google=g, email='other@example.com')
        check(poll(pg, lambda: len(g.trips) == 1), 'trip')
        back_from_google(pg)
        wait_label(pg, 'Neu verbinden')
        st = ls(pg, SETTINGS_KEY)
        check(ls(pg, TOKEN_KEY) is None and is_reconnect(badge(pg)), f'token dropped, badge reconnect ({badge(pg)})')
        check(st['driveAccountHint'] == HINT and st['driveFileId'] == 'file-1', 'hint and Drive IDs unchanged')
        check([urlparse(u).path for _, u, _ in log] == ['/drive/v3/about'], f'only the account lookup ({log})')
        check(gis(pg)['revoked'] == [], 'not revoked')
        check(st['driveAutoReconnect']['blocked'], 'off until a tap succeeds')
        check(resume(pg) != CONNECTING and len(g.trips) == 1, 'no second trip')
        ctx.close()
        g = FakeGoogle()
        ctx, pg, log = open_page(b, local={SETTINGS_KEY: ARMED, TOKEN_KEY: EXPIRED}, google=g, about_status=500)
        check(poll(pg, lambda: len(g.trips) == 1), 'trip (account email unreadable)')
        back_from_google(pg)
        wait_label(pg, 'Drive aktiv')
        st = ls(pg, SETTINGS_KEY)
        check(badge(pg)['label'] == 'Drive aktiv' and st['driveAccountHint'] == HINT and st['driveFileId'] == 'file-1',
              f'an unknown email keeps the link ({badge(pg)})')
        check(ls(pg, TOKEN_KEY) is None, 'an unconfirmed token serves this session only (not stored)')
        ctx.close()

        print('43b. the account lookup after a granted trip answers 401: "Neu verbinden", no second trip, still armed')
        g = FakeGoogle()
        ctx, pg, log = open_page(b, local={SETTINGS_KEY: ARMED_AUTO, TOKEN_KEY: EXPIRED}, google=g, about_status=401)
        check(poll(pg, lambda: len(g.trips) == 1), 'trip')
        back_from_google(pg)
        wait_label(pg, 'Neu verbinden')
        m = marker(pg)
        check(ls(pg, TOKEN_KEY) is None and is_reconnect(badge(pg)) and pg.locator('.toast').count() == 0,
              f'token dropped, badge reconnect, no toast ({badge(pg)})')
        check(m == {**armed_marker(), 'lastTripAt': m['lastTripAt']}, f'the marker stays armed ({m})')
        check([urlparse(u).path for _, u, _ in log] == ['/drive/v3/about'], f'no sync without a token ({log})')
        check(resume(pg) != CONNECTING and len(g.trips) == 1, 'no second trip in this session')
        ctx.close()

        print('44. five minutes between two trips; a trip by a page that sends the browser back')
        g = FakeGoogle()
        recent = {**ARMED, 'driveAutoReconnect': armed_marker(lastTripAt=now_ms() - 60 * 1000)}
        ctx, pg, log = open_page(b, local={SETTINGS_KEY: recent, TOKEN_KEY: EXPIRED}, google=g)
        check(no_trip(pg, g), 'a trip a minute ago: none now')
        ctx.close()
        g = FakeGoogle(via='page', probe='hold')
        earlier = {**ARMED, 'driveAutoReconnect': armed_marker(lastTripAt=now_ms() - 6 * 60 * 1000)}
        ctx, pg, log = open_page(b, local={SETTINGS_KEY: earlier, TOKEN_KEY: EXPIRED}, google=g)
        check(poll(pg, lambda: g.probes == 1), 'six minutes later: probe')
        history_before = pg.evaluate('history.length')
        g.release_probe()
        check(poll(pg, lambda: len(g.trips) == 1), 'six minutes later: trip')
        back_from_google(pg)
        wait_label(pg, 'Drive aktiv')
        adr = address(pg)
        check(badge(pg)['label'] == 'Drive aktiv' and adr['hash'] == '' and adr['length'] == history_before,
              f'connected, address clean, no extra history entry ({adr})')
        ctx.close()

        print('45. settings from before #30 are not armed; the first tap arms, the next opening reconnects')
        g = FakeGoogle()
        ctx, pg, log = open_page(b, local={SETTINGS_KEY: CONNECTED_SETTINGS, TOKEN_KEY: EXPIRED}, google=g)
        check(no_trip(pg, g) and is_reconnect(badge(pg)), 'unarmed: no trip')
        check(resume(pg) != CONNECTING and no_trip(pg, g), 'unarmed: no trip on a return either')
        tap_badge_and_sync(pg)
        check(marker(pg) == armed_marker(), f'the tap arms it ({marker(pg)})')
        expire_stored_token(pg)
        reopen(pg)
        check(poll(pg, lambda: len(g.trips) == 1), 'the next opening reconnects automatically')
        back_from_google(pg)
        wait_label(pg, 'Drive aktiv')
        check(badge(pg)['label'] == 'Drive aktiv', f'connected ({badge(pg)})')
        ctx.close()

        print('46. a tap sign-in in this session: no automatic trip next to it')
        g = FakeGoogle()
        ctx, pg, log = open_page(b, local={SETTINGS_KEY: ARMED, TOKEN_KEY: EXPIRED}, google=g, gis_mode='pending',
                                 init='window.__online = false;')
        check(no_trip(pg, g), 'offline at startup: no trip')
        pg.click('#btn-sync-status')  # the sign-in popup stays open
        pg.evaluate('window.__online = true')
        # The resume also resets the sign-in flag (a popup that never answers must not block taps).
        check(resume(pg) != CONNECTING and no_trip(pg, g), 'no trip while a tap sign-in may still answer')
        ctx.close()

        print('47. the page is still here after leaving (Q69): inert, given up after 60 s, only this opening skipped')
        # 'stay' answers the navigation with 204, so the app document stays alive (a held navigation
        # would block Playwright's evaluate and clock until it ends).
        def leaving_state(pg):
            return pg.evaluate("""() => ({ inert: document.body.inert,
              label: document.getElementById('sync-status-label').textContent, href: location.href })""")

        def trip_and_give_up(pg, g, n):
            check(poll(pg, lambda: len(g.trips) == n), f'trip {n} requested')
            st = leaving_state(pg)
            check(st['inert'] and st['label'] == CONNECTING, f'trip {n}: the page is inert while it leaves ({st})')
            m = marker(pg)
            check(m['pending'] is not None, f'trip {n}: pending while leaving ({m})')
            pg.keyboard.press('n')
            check(not pg.evaluate("document.getElementById('media-modal').open"), f'trip {n}: the "n" shortcut does nothing')
            pg.clock.run_for(30 * 1000)
            label_mid = resume(pg)
            st = leaving_state(pg)
            check(label_mid == CONNECTING and st['inert'] and marker(pg)['pending'] is not None,
                  f'trip {n}: a return to the app after 30 s does not give up ({label_mid}, {st})')
            pg.clock.run_for(31 * 1000)
            poll_label(pg, 'Neu verbinden')
            st = leaving_state(pg)
            check(st == {'inert': False, 'label': 'Neu verbinden', 'href': f'{base}/index.html'},
                  f'trip {n}: given up after 60 s, usable again ({st})')
            check(pg.locator('.media-card').count() == pg.evaluate(
                "JSON.parse(localStorage.getItem('plattenregal_catalog_v2') || '{\"items\":[]}').items.length"),
                f'trip {n}: the catalog is rendered again')
            check(resume(pg) != CONNECTING and len(g.trips) == n, f'trip {n}: no second trip in this opening')

        g = FakeGoogle(mode='stay')
        ctx, pg, log = open_page(b, local={SETTINGS_KEY: ARMED, TOKEN_KEY: EXPIRED}, google=g, clock=True)
        trip_and_give_up(pg, g, 1)
        m = marker(pg)
        check(m['strikes'] == 1 and not m['blocked'] and m['pending'] is None and m['lastTripAt'] > 0,
              f'one strike, not blocked, trip time kept ({m})')
        state = g.trips[0]['state']
        late = urlencode({'access_token': 'tok-late', 'token_type': 'Bearer', 'expires_in': '3599',
                          'scope': DRIVE_SCOPE, 'state': state})
        pg.goto(f'{base}/#{late}', wait_until='load')  # the answer arrives after the give-up
        wait_started(pg)
        check(ls(pg, TOKEN_KEY) is None and address(pg)['hash'] == '' and is_reconnect(badge(pg)),
              f'the late answer is not adopted, address cleared ({badge(pg)})')
        check(marker(pg) == m, f'and changes nothing ({marker(pg)})')
        tap_badge_and_sync(pg)
        check(gis(pg)['requests'] == [{'prompt': '', 'login_hint': HINT}], f'a tap reconnects by popup ({gis(pg)["requests"]})')
        m = marker(pg)
        check(m['strikes'] == 1 and not m['blocked'], f'the tap keeps the count ({m})')
        expire_stored_token(pg)
        patch_marker(pg, lastTripAt=0)
        reopen(pg)
        trip_and_give_up(pg, g, 2)  # the next opening tries again
        m = marker(pg)
        check(m['strikes'] == 2 and not m['blocked'], f'two give-ups in a row ({m})')
        patch_marker(pg, lastTripAt=0)
        reopen(pg)
        check(no_trip(pg, g, trips=2), 'off: no trip on the next opening')
        tap_badge_and_sync(pg)
        expire_stored_token(pg)
        reopen(pg)
        check(no_trip(pg, g, trips=2), 'a tap does not re-arm after two in a row')
        ctx.close()

        print('48. Google Identity Services not loaded: no trip (leaving could cut the script the tap needs)')
        g = FakeGoogle()
        ctx, pg, log = open_page(b, local={SETTINGS_KEY: ARMED, TOKEN_KEY: EXPIRED}, google=g, init='window.google = undefined;')
        check(no_trip(pg, g) and is_reconnect(badge(pg)), 'no trip without GIS')
        check(resume(pg) != CONNECTING and no_trip(pg, g), 'not on a return either')
        ctx.close()

        print('49. GIS arrives after the first render: the startup trip waits for it, then happens once')
        g = FakeGoogle(gis='hold')
        ctx, pg, log = open_page(b, local={SETTINGS_KEY: ARMED, TOKEN_KEY: EXPIRED}, google=g, gis_mock=False,
                                 wait_until='commit')
        check(poll(pg, lambda: len(g.gis_held) == 1), 'the GIS script is still loading')
        check(not pg.evaluate('Boolean(window.google?.accounts?.oauth2)'), 'GIS not there yet')
        check(poll(pg, lambda: is_reconnect(badge(pg))) and no_trip(pg, g), 'no trip before GIS')
        g.release_gis()
        check(poll(pg, lambda: len(g.trips) == 1), 'the trip starts once GIS has loaded')
        back_from_google(pg)
        wait_label(pg, 'Drive aktiv')
        check(badge(pg)['label'] == 'Drive aktiv' and len(g.trips) == 1 and g.probes == 1,
              f'connected, exactly one trip ({len(g.trips)} trips, {g.probes} probes)')
        ctx.close()

        print('49b. GIS never arrives (the script fails): no trip')
        g = FakeGoogle()
        ctx, pg, log = open_page(b, local={SETTINGS_KEY: ARMED, TOKEN_KEY: EXPIRED}, google=g, gis_mock=False)
        check(no_trip(pg, g) and is_reconnect(badge(pg)), 'no trip after the script failed')
        check(resume(pg) != CONNECTING and no_trip(pg, g), 'not on a return either')
        ctx.close()

        print('50. a reload while the account check after the return is pending: the unchecked token is not kept')
        g = FakeGoogle()
        held = []
        ctx, pg, log = open_page(b, local={SETTINGS_KEY: ARMED_AUTO, TOKEN_KEY: EXPIRED}, google=g, held=held,
                                 hold_if=lambda method, url, body: urlparse(url).path == '/drive/v3/about')
        check(poll(pg, lambda: len(g.trips) == 1), 'trip')
        back_from_google(pg)
        check(poll(pg, lambda: len(held) == 1), 'the account check is pending')
        check(badge(pg)['label'] == 'Prüfe Drive…' and ls(pg, TOKEN_KEY) is None,
              f'the token is in memory only while it is checked ({badge(pg)})')
        reopen(pg)
        check(ls(pg, TOKEN_KEY) is None and is_reconnect(badge(pg)), f'after the reload: no token ({badge(pg)})')
        check(no_trip(pg, g, trips=1), 'no second trip within five minutes')
        check(not log, f'no Drive request with the unchecked token ({log})')
        for answer in held:
            try:
                answer()
            except Exception:
                pass  # the page that asked is gone
        ctx.close()

        print('51. the settings cannot be stored after a passed check: the badge settles, the link holds for this session')
        fail_settings_after_return = """
        if (location.hash.includes('access_token')) {
          const realSet = Storage.prototype.setItem;
          Storage.prototype.setItem = function (key, value) {
            if (key === 'plattenregal_settings_v1') throw new DOMException('Quota exceeded', 'QuotaExceededError');
            return realSet.call(this, key, value);
          };
        }"""
        g = FakeGoogle()
        ctx, pg, log = open_page(b, local={SETTINGS_KEY: ARMED, TOKEN_KEY: EXPIRED}, google=g, init=fail_settings_after_return)
        check(poll(pg, lambda: len(g.trips) == 1), 'trip')
        back_from_google(pg)
        wait_label(pg, 'Drive aktiv')
        check(badge(pg)['label'] == 'Drive aktiv', f'the badge settles ({badge(pg)})')
        check(ls(pg, TOKEN_KEY)['accessToken'] == 'tok-redirect', 'the checked token is stored')
        ctx.close()

        print('52. the Client ID changes during a sign-in: the reconnect is not armed for either ID')
        ctx, pg, log = open_page(b, local={SETTINGS_KEY: CONNECTED_SETTINGS, TOKEN_KEY: EXPIRED}, gis_mode='hold')
        pg.click('#btn-sync-status')  # the popup is open
        open_settings(pg)
        pg.fill('#setting-client-id', 'other-client.example')
        pg.click('#btn-save-settings')
        pg.evaluate('window.__gisRelease()')
        wait_label(pg, 'Synchronisiert')
        st = ls(pg, SETTINGS_KEY)
        check(st['googleClientId'] == 'other-client.example' and st['driveAccountHint'] == HINT,
              f'new Client ID saved, hint stored ({st.get("driveAccountHint")})')
        check(st.get('driveAutoReconnect') is None, f'not armed ({st.get("driveAutoReconnect")})')
        ctx.close()
        g = FakeGoogle()
        held = []
        ctx, pg, log = open_page(b, local={SETTINGS_KEY: ARMED_AUTO, TOKEN_KEY: EXPIRED}, google=g, held=held,
                                 hold_if=lambda method, url, body: urlparse(url).path == '/drive/v3/about')
        check(poll(pg, lambda: len(g.trips) == 1), 'redirect: trip')
        back_from_google(pg)
        check(poll(pg, lambda: len(held) == 1), 'redirect: the account check is pending')
        open_settings(pg)
        pg.fill('#setting-client-id', 'other-client.example')
        pg.click('#btn-save-settings')
        held.pop()()
        wait_label(pg, 'Synchronisiert')  # the check has finished: the automatic sync ran
        m = marker(pg)
        check(m['clientKey'] == CLIENT_KEYS['test-client.example'] and m['clientKey'] != CLIENT_KEYS['other-client.example'],
              f'redirect: not armed for the new Client ID ({m})')
        check(resume(pg) != CONNECTING, 'redirect: and no trip for it')
        ctx.close()

        print('53. a JSON import still reading its file blocks the trip; once it ends, a return trips')
        hold_text = """
        const realText = Blob.prototype.text;
        File.prototype.text = function () {
          return new Promise((resolve, reject) => { window.__releaseText = () => realText.call(this).then(resolve, reject); });
        };
        window.__online = false;"""
        g = FakeGoogle()
        dialogs = []
        ctx, pg, log = open_page(b, local={SETTINGS_KEY: ARMED, TOKEN_KEY: EXPIRED}, google=g, init=hold_text)
        pg.on('dialog', lambda d: (dialogs.append(d.message), d.dismiss()))
        check(no_trip(pg, g), 'offline at startup: no trip')
        open_settings(pg)
        pg.set_input_files('#import-json-input', files=[{
            'name': 'backup.json', 'mimeType': 'application/json', 'buffer': json.dumps(REMOTE_CATALOG).encode('utf-8')}])
        check(poll(pg, lambda: pg.evaluate('typeof window.__releaseText === "function"')), 'the import is reading its file')
        close_settings(pg)
        pg.evaluate('window.__online = true')
        check(resume(pg) != CONNECTING and no_trip(pg, g), 'no trip while the import runs')
        pg.evaluate('window.__releaseText()')
        check(poll(pg, lambda: len(dialogs) == 1), 'the import asks (cancelled)')
        check(resume(pg) == CONNECTING, 'once it ended, a return trips')
        check(poll(pg, lambda: len(g.trips) == 1), 'trip')
        ctx.close()

        print('54. the account check after the return is interrupted: "Trennen", "Leeren", a sign-in by tap')
        def held_check(**opts):
            g = FakeGoogle()
            held = []
            first = [True]

            def hold_first_about(method, url, body):
                if urlparse(url).path == '/drive/v3/about' and first[0]:
                    first[0] = False
                    return True
                return False
            ctx, pg, log = open_page(b, local={SETTINGS_KEY: ARMED, TOKEN_KEY: EXPIRED}, google=g, held=held,
                                     hold_if=hold_first_about, **opts)
            check(poll(pg, lambda: len(g.trips) == 1), 'trip')
            back_from_google(pg)
            check(poll(pg, lambda: len(held) == 1), 'the account check is pending')
            return ctx, pg, log, held

        def release(held):
            for answer in held:
                try:
                    answer()
                except Exception:
                    pass  # the page aborted the request

        print('  54a. "Trennen"')
        ctx, pg, log, held = held_check()
        open_settings(pg)
        pg.click('#btn-gdrive-disconnect')
        release(held)
        wait_label(pg, 'Drive getrennt')
        check(marker(pg) is None and ls(pg, TOKEN_KEY) is None and badge(pg)['label'] == 'Drive getrennt',
              f'marker cleared, no token, badge ({badge(pg)})')
        check([urlparse(u).path for _, u, _ in log] == ['/drive/v3/about'], f'no further request ({log})')
        ctx.close()

        print('  54b. "Lokalen Katalog leeren"')
        ctx, pg, log, held = held_check()
        pg.on('dialog', lambda d: d.accept())
        open_settings(pg)
        pg.click('#btn-clear-local')
        release(held)
        poll_label(pg, 'Neu verbinden')
        check(ls(pg, TOKEN_KEY) is None and is_reconnect(badge(pg)), f'the unchecked token is dropped ({badge(pg)})')
        check([urlparse(u).path for _, u, _ in log] == ['/drive/v3/about'], f'no further request ({log})')
        ctx.close()

        print('  54c. "Neu anmelden" by tap; the redirect token belongs to another account')
        ctx, pg, log, held = held_check(email=lambda auth: 'other@example.com' if 'tok-redirect' in auth else HINT)
        open_settings(pg)
        check(pg.text_content('#btn-gdrive-connect') == 'Neu anmelden', 'connected in memory: "Neu anmelden"')
        pg.click('#btn-gdrive-connect')
        check(poll(pg, lambda: ls(pg, TOKEN_KEY) is not None and ls(pg, TOKEN_KEY)['accessToken'] == 'tok-new'),
              'the popup token is stored')
        release(held)  # the redirect check finishes after the tap took over
        wait_label(pg, 'Synchronisiert')
        m = marker(pg)
        check(ls(pg, TOKEN_KEY)['accessToken'] == 'tok-new' and not m['blocked'] and m['clientKey'] == CLIENT_KEYS['test-client.example'],
              f'the redirect check stands down: token kept, armed by the tap ({m})')
        sync_tokens = [t for (_, u, _), t in zip(log, log.tokens) if urlparse(u).path != '/drive/v3/about']
        check(sync_tokens and all(t == 'Bearer tok-new' for t in sync_tokens), f'the sync uses the popup token ({sync_tokens})')
        ctx.close()

        b.close()
except Exception as exc:
    failures.append(f'exception: {exc}')
    print('FAILED:', exc)
finally:
    srv.shutdown()

for e in errors:
    print(e)
ok = not failures and not errors
print('E2E', 'PASS' if ok else 'FAIL')
sys.exit(0 if ok else 1)
