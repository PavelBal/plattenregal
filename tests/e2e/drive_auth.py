# E2E test for Google Drive reconnect handling (issue #1).
# Usage: python3 -I tests/e2e/drive_auth.py <repoRoot>
# Serves <repoRoot> on a free local port and runs headless Chrome with all external hosts
# blocked. Google Identity Services is replaced by a recording mock (add_init_script) and the
# Drive REST endpoints by fakes (page.route). Prints "E2E PASS" and exits 0 on success.
import sys, json, threading, http.server, functools, socketserver, time
from urllib.parse import urlparse, parse_qs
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
CONNECTED_SETTINGS = {
    'googleClientId': 'test-client.example',
    'autoSync': True,
    'driveFileId': 'file-1',
    'driveFolderId': 'folder-1',
    'driveCoversFolderId': 'covers-1',
    'lastRemoteModifiedTime': REMOTE_MODIFIED,
    'driveAccountHint': HINT,
}

GIS_MOCK = """
(() => {
  window.__gis = { init: [], requests: [], revoked: [] };
  window.google = { accounts: { oauth2: {
    initTokenClient(config) {
      window.__gis.init.push({ client_id: config.client_id, scope: config.scope,
        login_hint: 'login_hint' in config ? config.login_hint : null });
      return { requestAccessToken(overrides) {
        window.__gis.requests.push(overrides || {});
        setTimeout(() => config.callback({ access_token: 'tok-new', expires_in: 3599 }), 0);
      } };
    },
    revoke(token, done) { window.__gis.revoked.push(token); if (done) done(); }
  } } };
})();
"""

errors, failures = [], []


def check(cond, msg):
    if not cond:
        failures.append(msg)
        print('  FAIL:', msg)
    else:
        print('  ok:', msg)


def seed_script(local=None, session=None):
    lines = []
    for k, v in (local or {}).items():
        lines.append(f'localStorage.setItem({json.dumps(k)}, {json.dumps(json.dumps(v))});')
    for k, v in (session or {}).items():
        lines.append(f'sessionStorage.setItem({json.dumps(k)}, {json.dumps(json.dumps(v))});')
    # Seed only on the first document of the context, never on reloads.
    return "if (!sessionStorage.getItem('__seeded')) {" + ''.join(lines) + "sessionStorage.setItem('__seeded', '1');}"


def make_drive(status_override=None):
    log = []

    def handler(route):
        req = route.request
        url = req.url
        cors = {'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': '*',
                'Access-Control-Allow-Methods': 'GET, POST, PATCH, DELETE, OPTIONS'}
        if req.method == 'OPTIONS':
            return route.fulfill(status=204, headers=cors)
        log.append((req.method, url))

        def reply(body, status=200):
            route.fulfill(status=status, headers={**cors, 'Content-Type': 'application/json'},
                          body=json.dumps(body))

        if status_override:
            return reply({'error': {'code': status_override}}, status_override)
        u = urlparse(url)
        qs = parse_qs(u.query)
        if u.path == '/drive/v3/about':
            return reply({'user': {'emailAddress': HINT}})
        if u.path == '/drive/v3/files' and req.method == 'GET':
            q = qs.get('q', [''])[0]
            if 'google-apps.folder' in q:
                return reply({'files': [{'id': 'folder-1', 'name': 'Plattenregal', 'modifiedTime': REMOTE_MODIFIED}]})
            return reply({'files': [{'id': 'file-1', 'name': 'catalog.json', 'modifiedTime': REMOTE_MODIFIED}]})
        if u.path == '/drive/v3/files' and req.method == 'POST':
            return reply({'id': 'folder-new', 'name': 'x'})
        if u.path == '/drive/v3/files/file-1':
            if qs.get('alt') == ['media']:
                return reply(REMOTE_CATALOG)
            return reply({'id': 'file-1', 'name': 'catalog.json', 'modifiedTime': REMOTE_MODIFIED, 'trashed': False})
        if u.path.startswith('/upload/drive/v3/files'):
            return reply({'id': 'file-1', 'modifiedTime': '2026-12-02T10:00:00.000Z'})
        return reply({'error': 'unexpected'}, 404)

    return log, handler


def open_page(browser, local=None, session=None, drive_status=None, clock=False):
    ctx = browser.new_context(service_workers='block')
    ctx.set_default_timeout(5000)
    pg = ctx.new_page()
    pg.on('pageerror', lambda e: errors.append(f'pageerror: {e}'))
    log, drive = make_drive(drive_status)

    def router(route):
        url = route.request.url
        if url.startswith(base):
            return route.continue_()
        if url.startswith('https://www.googleapis.com/'):
            return drive(route)
        return route.abort()

    pg.route('**/*', router)
    pg.add_init_script(GIS_MOCK)
    pg.add_init_script(seed_script(local, session))
    if clock:
        pg.clock.install()
    pg.goto(f'{base}/index.html', wait_until='load')
    pg.wait_for_function("document.getElementById('sync-status-label').textContent !== ''")
    pg.wait_for_timeout(200)
    return ctx, pg, log


def badge(pg):
    return pg.evaluate("""() => ({
      label: document.getElementById('sync-status-label').textContent,
      cls: document.getElementById('btn-sync-status').className })""")


def gis(pg):
    return pg.evaluate('window.__gis')


def ls(pg, key):
    raw = pg.evaluate(f'localStorage.getItem({json.dumps(key)})')
    return json.loads(raw) if raw else None


def settings_open(pg):
    return pg.evaluate("document.getElementById('settings-modal').open")


def wait_label(pg, label, timeout=5000):
    try:
        pg.wait_for_function(
            f"document.getElementById('sync-status-label').textContent === {json.dumps(label)}", timeout=timeout)
    except Exception:
        pass


now_ms = lambda: int(time.time() * 1000)

try:
    with sync_playwright() as p:
        b = p.chromium.launch(executable_path='/usr/bin/google-chrome', args=['--no-proxy-server'])

        print('1. relaunch with an unexpired token')
        ctx, pg, log = open_page(b, local={
            SETTINGS_KEY: CONNECTED_SETTINGS,
            TOKEN_KEY: {'accessToken': 'tok-valid', 'expiresAt': now_ms() + 3600 * 1000}})
        bd = badge(pg)
        check(bd['label'] == 'Drive aktiv' and 'sync-ok' in bd['cls'], f'badge connected ({bd})')
        check(len(gis(pg)['requests']) == 0, 'no requestAccessToken call')
        ctx.close()

        print('1b. legacy sessionStorage token is migrated to localStorage')
        ctx, pg, log = open_page(b, local={SETTINGS_KEY: CONNECTED_SETTINGS}, session={
            TOKEN_KEY: {'accessToken': 'tok-legacy', 'expiresAt': now_ms() + 3600 * 1000}})
        check(badge(pg)['label'] == 'Drive aktiv', 'badge connected from legacy token')
        check(pg.evaluate(f'sessionStorage.getItem({json.dumps(TOKEN_KEY)})') is None, 'legacy entry removed')
        check((ls(pg, TOKEN_KEY) or {}).get('accessToken') == 'tok-legacy', 'token now in localStorage')
        ctx.close()

        print('2+3. relaunch with an expired token, then tap the badge')
        ctx, pg, log = open_page(b, local={
            SETTINGS_KEY: CONNECTED_SETTINGS,
            TOKEN_KEY: {'accessToken': 'tok-old', 'expiresAt': now_ms() - 1000}})
        bd = badge(pg)
        check(bd['label'] == 'Neu verbinden' and 'sync-warn' in bd['cls'], f'badge reconnect/warn ({bd})')
        check(len(gis(pg)['requests']) == 0, 'no requestAccessToken call without a gesture')
        check(ls(pg, TOKEN_KEY) is None, 'expired token removed from localStorage')
        check(pg.locator('.toast').count() == 0, 'no toast at startup')
        pg.click('#btn-sync-status')
        wait_label(pg, 'Synchronisiert')
        g = gis(pg)
        check(len(g['requests']) == 1, f'one requestAccessToken call ({g["requests"]})')
        if g['requests']:
            check(g['requests'][0].get('prompt') == '', 'prompt is empty')
            check(g['requests'][0].get('login_hint') == HINT, 'login_hint passed to requestAccessToken')
        check(bool(g['init']) and g['init'][-1]['login_hint'] == HINT, 'login_hint passed to initTokenClient')
        check(badge(pg)['label'] == 'Synchronisiert', f'synced after reconnect ({badge(pg)})')
        check(not settings_open(pg), 'settings did not open')
        check(pg.locator('.media-card').count() == 2, 'remote catalog loaded')
        check((ls(pg, TOKEN_KEY) or {}).get('accessToken') == 'tok-new', 'new token stored in localStorage')
        s = ls(pg, SETTINGS_KEY)
        check(s.get('driveAccountHint') == HINT, 'account hint kept in settings')
        cat_raw = pg.evaluate(f'localStorage.getItem({json.dumps(CATALOG_KEY)})') or ''
        check('tok-new' not in cat_raw and HINT not in cat_raw and 'driveAccountHint' not in cat_raw,
              'token and hint not in catalog')
        check('tok-new' not in json.dumps(s), 'token not in settings')

        print('6. "Trennen" clears token and hint, revokes, badge not red')
        if not settings_open(pg):
            pg.click('#btn-open-settings')
        pg.click('#btn-gdrive-disconnect')
        pg.wait_for_timeout(200)
        check(ls(pg, TOKEN_KEY) is None, 'token removed from localStorage')
        check(pg.evaluate(f'sessionStorage.getItem({json.dumps(TOKEN_KEY)})') is None, 'token not in sessionStorage')
        check(ls(pg, SETTINGS_KEY).get('driveAccountHint') == '', 'hint cleared')
        check(gis(pg)['revoked'] == ['tok-new'], 'token revoked')
        bd = badge(pg)
        check(bd['label'] == 'Drive getrennt' and 'sync-warn' not in bd['cls'], f'badge after Trennen ({bd})')
        ctx.close()

        print('4. no client ID: tapping the badge opens settings')
        ctx, pg, log = open_page(b)
        check(badge(pg)['label'] == 'Lokal', 'badge local')
        pg.click('#btn-sync-status')
        pg.wait_for_timeout(200)
        check(settings_open(pg), 'settings opened')
        check(len(gis(pg)['requests']) == 0, 'no requestAccessToken call')
        ctx.close()

        print('5. first-time connect from settings')
        ctx, pg, log = open_page(b, local={SETTINGS_KEY: {'googleClientId': 'test-client.example'}})
        check(badge(pg)['label'] == 'Drive getrennt', f'badge before first connect ({badge(pg)})')
        pg.click('#btn-sync-status')
        pg.wait_for_timeout(200)
        check(settings_open(pg), 'badge opens settings before the first connect')
        pg.click('#btn-gdrive-connect')
        wait_label(pg, 'Synchronisiert')
        g = gis(pg)
        check(len(g['requests']) == 1 and g['requests'][0].get('prompt') == '', f'connect with prompt "" ({g["requests"]})')
        check(badge(pg)['label'] == 'Synchronisiert',
              f'synced after first connect ({badge(pg)}, toasts: {pg.locator(".toast").all_text_contents()})')
        check(ls(pg, SETTINGS_KEY).get('driveAccountHint') == HINT, 'hint stored after first connect')
        check(pg.locator('#btn-gdrive-connect').text_content() == 'Neu anmelden', 'settings show connected state')
        print('5b. "Neu anmelden" asks for the account')
        pg.click('#btn-gdrive-connect')
        pg.wait_for_function('window.__gis.requests.length === 2')
        r = gis(pg)['requests'][1]
        check(r.get('prompt') == 'select_account' and 'login_hint' not in r, f'switch account request ({r})')
        ctx.close()

        print('7. a 401 from Drive clears the token and asks to reconnect')
        ctx, pg, log = open_page(b, drive_status=401, local={
            SETTINGS_KEY: CONNECTED_SETTINGS,
            TOKEN_KEY: {'accessToken': 'tok-valid', 'expiresAt': now_ms() + 3600 * 1000}})
        check(badge(pg)['label'] == 'Drive aktiv', 'connected before the 401')
        pg.click('#btn-sync-status')
        wait_label(pg, 'Neu verbinden')
        bd = badge(pg)
        check(bd['label'] == 'Neu verbinden' and 'sync-warn' in bd['cls'], f'badge reconnect after 401 ({bd})')
        check(ls(pg, TOKEN_KEY) is None, 'token cleared after 401')
        check(len(log) >= 1, 'Drive was called')
        check(len(gis(pg)['requests']) == 0, 'no requestAccessToken call without a gesture')
        ctx.close()

        print('8. local edit after the token expired mid-session')
        ctx, pg, log = open_page(b, clock=True, local={
            SETTINGS_KEY: CONNECTED_SETTINGS,
            TOKEN_KEY: {'accessToken': 'tok-valid', 'expiresAt': now_ms() + 120 * 1000}})
        check(badge(pg)['label'] == 'Drive aktiv', 'connected at start')
        # Move the clock past the expiry without firing timers, then edit locally.
        pg.clock.set_system_time(now_ms() + 3600 * 1000)
        pg.click('#empty-demo-btn')
        pg.wait_for_timeout(100)
        bd = badge(pg)
        check(bd['label'] == 'Neu verbinden' and 'sync-warn' in bd['cls'], f'badge reconnect after edit ({bd})')
        check(len(gis(pg)['requests']) == 0, 'no requestAccessToken call without a gesture')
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
