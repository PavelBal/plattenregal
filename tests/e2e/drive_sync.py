# E2E test for the three-way Google Drive sync (issue #2).
# Usage: python3 -I tests/e2e/drive_sync.py <repoRoot>
# Serves <repoRoot> on a free local port and runs headless Chrome with all external hosts
# blocked. Google Identity Services is replaced by a mock (add_init_script) and Drive by an
# in-memory fake (page.route) that stores catalog.json and its modifiedTime, so "another
# device" is simulated by changing the fake between page loads or while a request is held.
# All tokens and IDs are fake. Prints "E2E PASS" and exits 0 on success.
import sys, os, re, json, base64, threading, http.server, functools, socketserver, time, zlib, struct, subprocess
from contextlib import contextmanager
from urllib.parse import urlparse, parse_qs, urlencode
from playwright.sync_api import sync_playwright, Error as PlaywrightError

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

M0 = '2026-12-01T10:00:00.000Z'  # remote modifiedTime at the last sync
M1 = '2026-12-03T10:00:00.000Z'  # remote modifiedTime after another device pushed
M2 = '2026-12-05T10:00:00.000Z'  # ... and after it pushed once more
U0 = '2026-12-01T09:59:00.000Z'  # local updatedAt at the last sync
U1 = '2026-12-03T09:59:00.000Z'  # updatedAt of the catalog another device pushed
U2 = '2026-12-04T08:00:00.000Z'  # local updatedAt after a local edit
U3 = '2026-12-05T09:59:00.000Z'  # updatedAt of the other device's second push


def item(i, prefix):
    return {'id': f'{prefix}{i}', 'artist': f'{prefix.upper()} Artist', 'title': f'{prefix.upper()} Title {i}', 'format': 'Vinyl'}


def catalog(updated_at, n, prefix):
    return {'schemaVersion': 2, 'updatedAt': updated_at, 'revision': 1, 'items': [item(i, prefix) for i in range(n)]}


LOCAL_SYNCED = catalog(U0, 1, 'l')   # unchanged since the last sync
LOCAL_EDITED = catalog(U2, 2, 'l')   # edited since the last sync
REMOTE_OTHER = catalog(U1, 3, 'r')   # pushed by another device

BASE_SETTINGS = {
    'googleClientId': 'test-client.example',
    'autoSync': True,
    'driveFileId': 'file-1',
    'driveFolderId': 'folder-1',
    'driveCoversFolderId': 'covers-1',
    'driveAccountHint': HINT,
}
BASELINE = {**BASE_SETTINGS, 'lastRemoteModifiedTime': M0, 'lastSyncedLocalUpdatedAt': U0}

GIS_MOCK = """
(() => {
  window.__gis = { requests: [] };
  window.google = { accounts: { oauth2: {
    initTokenClient(config) {
      return { requestAccessToken(overrides) {
        window.__gis.requests.push(overrides || {});
        setTimeout(() => config.callback({ access_token: 'tok-new', expires_in: '3599' }), 0);
      } };
    },
    revoke(token, done) { if (done) done(); }
  } } };
})();
"""

# Date.now offset for the resume throttle: window.__nowOffset (ms) is added to every reading.
# window.__cacheDeleteGate (a promise) holds Cache.delete(), e.g. the cover cleanup of a deletion.
CLOCK_OFFSET = """
(() => {
  const realNow = Date.now.bind(Date);
  window.__nowOffset = 0;
  Date.now = () => realNow() + window.__nowOffset;
  const realDelete = Cache.prototype.delete;
  Cache.prototype.delete = function (...args) {
    const gate = window.__cacheDeleteGate;
    return gate ? gate.then(() => realDelete.apply(this, args)) : realDelete.apply(this, args);
  };
})();
"""

REASON_REMOTE = 'auf einem anderen Gerät verändert'
REASON_NO_BASELINE = 'Dieses Gerät wurde noch nicht mit Google Drive abgeglichen, und die Kataloge unterscheiden sich.'
UP_TO_DATE = 'Bereits auf dem neuesten Stand.'

errors, failures = [], []


def check(cond, msg):
    if not cond:
        failures.append(msg)
        print('  FAIL:', msg)
    else:
        print('  ok:', msg)


def seed_script(local):
    lines = ["if (!sessionStorage.getItem('__seeded')) {"]
    for k, v in (local or {}).items():
        lines.append(f'localStorage.setItem({json.dumps(k)}, {json.dumps(json.dumps(v))});')
    lines.append("sessionStorage.setItem('__seeded', '1');}")
    return ''.join(lines)


class FakeDrive:
    """In-memory Drive with one folder pair and at most one catalog.json.
    hold: {kind: n or [i, ...]} keeps the first n (or the i-th, 1-based) requests of a kind
    ('download', 'upload', 'cover', 'cover-download', 'meta', ...) unanswered until release().
    meta_status: HTTP status for catalog metadata requests. offline: every request fails.
    lose_upload_reply: how many catalog uploads reach Drive but never get an answer.
    email: the account's email address.
    covers: own cover photos on Drive, {file ID: bytes}. A download by file ID is logged as
    'cover-download' and gets the content of request time (cover_status, read at answer time,
    makes it fail), a DELETE as 'cover-delete' (the file is removed)."""

    def __init__(self, remote=None, modified=M0, trashed=False, upload_status=200, meta_status=200,
                 hold=None, offline=False, lose_upload_reply=0, email=HINT, covers=None):
        self.remote = remote          # catalog dict or None (no file)
        self.modified = modified
        self.trashed = trashed
        self.file_id = 'file-1' if remote is not None else None
        self.upload_status = upload_status
        self.meta_status = meta_status
        self.hold = {k: (set(v) if isinstance(v, (list, tuple, set)) else set(range(1, v + 1)))
                     for k, v in (hold or {}).items()}
        self.seen = {}
        self.offline = offline
        self.held = []                # (kind, callable) that answer held requests
        self.log = []                 # (kind, method, url)
        self.uploaded = []            # catalogs received by uploads
        self.counter = 0
        self.lose_upload_reply = lose_upload_reply
        self.email = email
        self.failed = []              # (method, url) of Drive requests the page aborted
        self.covers = dict(covers or {})
        self.cover_status = 200
        self.cover_bodies = []        # request bodies of own photo uploads
        self.cover_ok_bodies = []     # ... of those that succeeded
        self.cover_upload_errors = [] # HTTP statuses for the next photo uploads, one per attempt
        self.cover_created = 0        # created photo files get cover-file-1, -2, ...
        self.cover_ids = {}           # item ID → Drive ID of its last successful photo upload

    def push_from_other_device(self, cat, modified):
        self.remote, self.modified, self.trashed = cat, modified, False

    def release(self, kind=None):
        """Answers the held requests (only those of one kind, if given) in request order."""
        held = [a for k, a in self.held if kind is None or k == kind]
        self.held = [(k, a) for k, a in self.held if kind is not None and k != kind]
        for answer in held:
            try:
                answer()
            except PlaywrightError:
                pass  # the page aborted the request (deadline, "Trennen", clear)

    def handle(self, route):
        req = route.request
        cors = {'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': '*',
                'Access-Control-Allow-Methods': 'GET, POST, PATCH, DELETE, OPTIONS'}
        if req.method == 'OPTIONS':
            return route.fulfill(status=204, headers=cors)
        if self.offline:
            self.log.append(('offline', req.method, req.url))
            return route.abort('internetdisconnected')
        u = urlparse(req.url)
        qs = parse_qs(u.query)
        body = (req.post_data_buffer or b'').decode('utf-8', errors='replace')

        def reply(payload, status=200):
            route.fulfill(status=status, headers={**cors, 'Content-Type': 'application/json'}, body=json.dumps(payload))

        def logged(kind, respond):
            self.log.append((kind, req.method, req.url))
            self.seen[kind] = self.seen.get(kind, 0) + 1
            if self.seen[kind] in self.hold.get(kind, ()):
                self.held.append((kind, respond))
            else:
                respond()

        live = self.remote is not None and not self.trashed
        if u.path == '/drive/v3/about':
            return logged('about', lambda: reply({'user': {'emailAddress': self.email}}))
        if u.path == '/drive/v3/files' and req.method == 'GET':
            q = qs.get('q', [''])[0]
            if 'google-apps.folder' in q:
                fid = 'covers-1' if "'folder-1' in parents" in q else 'folder-1'
                return logged('list', lambda: reply({'files': [{'id': fid, 'name': 'x', 'modifiedTime': M0}]}))
            if '.jpg' in q:  # cover lookup by name: no cover files on this Drive
                return logged('list', lambda: reply({'files': []}))
            files = [{'id': self.file_id, 'name': 'catalog.json', 'modifiedTime': self.modified}] if live else []
            return logged('list', lambda: reply({'files': files}))
        if u.path == '/drive/v3/files' and req.method == 'POST':
            return logged('folder-create', lambda: reply({'id': 'folder-new', 'name': 'x'}))
        if u.path.startswith('/drive/v3/files/'):
            fid = u.path.rsplit('/', 1)[1]
            if req.method == 'DELETE':
                def delete():
                    self.covers.pop(fid, None)
                    route.fulfill(status=204, headers=cors, body='')
                return logged('cover-delete', delete)
            if qs.get('alt') == ['media'] and fid in self.covers:
                content = self.covers[fid]  # the photo as it was when the download started

                def send_cover():
                    if self.cover_status != 200:
                        return reply({'error': {'code': self.cover_status}}, self.cover_status)
                    route.fulfill(status=200, headers={**cors, 'Content-Type': 'image/jpeg'}, body=content)
                return logged('cover-download', send_cover)
            if qs.get('alt') == ['media']:
                if self.remote is None or fid != self.file_id:
                    return logged('download', lambda: reply({'error': {'code': 404}}, 404))
                # Answered with the content at release time, like a slow download would be.
                return logged('download', lambda: reply(self.remote))
            if self.meta_status != 200:
                return logged('meta', lambda: reply({'error': {'code': self.meta_status}}, self.meta_status))
            if self.remote is None or fid != self.file_id:
                return logged('meta', lambda: reply({'error': {'code': 404}}, 404))
            return logged('meta', lambda: reply({'id': fid, 'name': 'catalog.json', 'modifiedTime': self.modified, 'trashed': self.trashed}))
        if u.path.startswith('/upload/drive/v3/files') and 'modifiedTime' not in qs.get('fields', [''])[0]:
            body_bytes = req.post_data_buffer or b''
            self.cover_bodies.append(body_bytes)

            def answer_cover():  # own cover photo upload; cover_upload_errors fail the next ones
                if self.cover_upload_errors:
                    status = self.cover_upload_errors.pop(0)
                    return reply({'error': {'code': status}}, status)
                if req.method == 'PATCH':  # an update keeps the file's ID
                    file_id = u.path.rsplit('/', 1)[1]
                else:
                    self.cover_created += 1
                    file_id = f'cover-file-{self.cover_created}'
                self.cover_ok_bodies.append(body_bytes)
                name = re.search(rb'"name":"([^"]+)\.jpg"', body_bytes)
                if name:
                    self.cover_ids[name.group(1).decode()] = file_id
                parts = body_bytes.split(b'\r\n\r\n', 2)
                if len(parts) == 3:  # the photo, as stored on Drive
                    self.covers[file_id] = parts[2].rsplit(b'\r\n--', 1)[0]
                reply({'id': file_id})
            return logged('cover', answer_cover)
        if u.path.startswith('/upload/drive/v3/files'):
            target = u.path.rsplit('/', 1)[1] if req.method == 'PATCH' else None

            def respond():
                if target is not None and (self.remote is None or self.trashed or target != self.file_id):
                    # Like Drive: an update of a missing, trashed or other file is not found.
                    return reply({'error': {'code': 404, 'message': 'File not found'}}, 404)
                if self.upload_status != 200:
                    return reply({'error': {'code': self.upload_status}}, self.upload_status)
                part = next(p for p in body.split('\r\n\r\n') if '"schemaVersion"' in p)
                self.remote = json.loads(part[:part.rindex('}') + 1])
                self.uploaded.append(self.remote)
                if req.method == 'POST':
                    self.file_id = f'file-{self.counter + 2}'
                    self.trashed = False
                self.counter += 1
                self.modified = f'2026-12-10T10:00:{self.counter:02d}.000Z'
                if self.lose_upload_reply > 0:  # written on Drive, but the answer never arrives
                    self.lose_upload_reply -= 1
                    return None
                reply({'id': self.file_id, 'modifiedTime': self.modified})
            return logged('upload', respond)
        return logged('other', lambda: reply({'error': 'unexpected'}, 404))

    def kinds(self, kind):
        return [(m, url) for k, m, url in self.log if k == kind]


def valid_token(seconds=3600):
    return {'accessToken': 'tok-valid', 'expiresAt': int(time.time() * 1000) + seconds * 1000}


EXPIRED = {'accessToken': 'tok-old', 'expiresAt': 0}
BUSY = ['Prüfe Drive…', 'Synchronisiere…']


contexts = []  # browser contexts of the running scenario
confirm_answers = []  # answers for the next window.confirm() calls; accepted when empty
confirm_log = []  # messages of all window.confirm() calls


def on_confirm(dialog):
    confirm_log.append(dialog.message)
    if confirm_answers.pop(0) if confirm_answers else True:
        dialog.accept()
    else:
        dialog.dismiss()


@contextmanager
def scenario(title):
    """Runs one scenario: an exception fails it without hiding the later ones."""
    print(title)
    try:
        yield
    except Exception as exc:
        failures.append(f'{title}: exception: {exc}')
        print('  FAILED:', exc)
    finally:
        confirm_answers.clear()
        confirm_log.clear()
        while contexts:
            try:
                contexts.pop().close()
            except Exception:
                pass


# The served storage-interface.js always gets DEFAULT_GOOGLE_CLIENT_ID '' (or a scenario's fake
# preset), so the suite does not depend on the value the repository ships (same as drive_auth.py).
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


class GoogleGrant:
    """accounts.google.com for the automatic reconnect (issue #30): the reachability probe answers
    and every trip comes straight back with a token (see FakeGoogle in drive_auth.py)."""

    def __init__(self):
        self.trips = []
        self.probes = 0

    def handle(self, route):
        req = route.request
        u = urlparse(req.url)
        if u.path == '/gsi/client' and req.resource_type == 'fetch':
            self.probes += 1
            return route.fulfill(status=200, headers={'Content-Type': 'text/javascript'}, body='')
        if u.path == '/o/oauth2/v2/auth' and req.resource_type == 'document':
            q = {k: v[0] for k, v in parse_qs(u.query).items()}
            self.trips.append(q)
            answer = urlencode({'access_token': 'tok-redirect', 'token_type': 'Bearer', 'expires_in': '3599',
                                'scope': 'https://www.googleapis.com/auth/drive.file', 'state': q.get('state', '')})
            return route.fulfill(status=302, headers={'Location': f"{q.get('redirect_uri', '')}#{answer}"})
        return route.abort()


def module_client_key(client_id):
    """clientKey() of js/core/drive-redirect.js for the armed fixtures, computed by the module itself."""
    script = "import { clientKey } from './js/core/drive-redirect.js'; console.log(JSON.stringify(clientKey(process.argv[1])));"
    out = subprocess.run(['node', '--input-type=module', '-e', script, client_id], cwd=root, capture_output=True, text=True, check=True)
    return json.loads(out.stdout)


ARMED_MARKER = {'clientKey': module_client_key('test-client.example'), 'blocked': False, 'strikes': 0,
                'lastTripAt': 0, 'pending': None}
# navigator.onLine follows window.__online; this init script starts the page offline.
START_OFFLINE = """
Object.defineProperty(Navigator.prototype, 'onLine', { configurable: true, get() { return window.__online !== false; } });
window.__online = false;
"""


def open_page(browser, drive, local, settle=True, init=None, clock=False, preset='', covers=None, google=None):
    """clock=True installs Playwright's fake clock, which replaces the window.__nowOffset shim;
    such scenarios move time with pg.clock.run_for() instead. preset: the DEFAULT_GOOGLE_CLIENT_ID
    the app is served with.
    covers: {item ID: (content, version or None)} stored in the cover cache before the app
    starts (version None: a legacy entry without the X-Cover-Version header). The seeding page
    (icons/icon.svg) runs the init scripts too, so covers= cannot be combined with an init that
    breaks the Cache API (NO_CACHE_API).
    google: a GoogleGrant for accounts.google.com (otherwise every request there is blocked); the
    caller waits for the trip (settle is ignored)."""
    ctx = browser.new_context(service_workers='block', locale='de-DE')
    contexts.append(ctx)
    ctx.set_default_timeout(5000)
    pg = ctx.new_page()
    pg.on('pageerror', lambda e: errors.append(f'pageerror: {e}'))
    pg.on('dialog', on_confirm)  # window.confirm in "Lokalen Katalog leeren" and "Löschen"

    def router(route):
        url = route.request.url
        if url.startswith(base) and urlparse(url).path == f'/{STORAGE_MODULE}':
            return route.fulfill(status=200, content_type='text/javascript; charset=utf-8', body=preset_module(preset))
        if url.startswith(base):
            return route.continue_()
        if url.startswith('https://www.googleapis.com/'):
            return drive.handle(route)
        if google and url.startswith('https://accounts.google.com/'):
            return google.handle(route)
        if url.startswith('https://covers.example/'):  # official covers in the tests
            return route.fulfill(status=200, headers={'Content-Type': 'image/png', 'Access-Control-Allow-Origin': '*'},
                                 body=photo('official'))
        return route.abort()

    pg.route('**/*', router)
    pg.on('requestfailed', lambda r: drive.failed.append((r.method, r.url))
          if r.url.startswith('https://www.googleapis.com/') else None)
    pg.add_init_script(seed_script(local))
    pg.add_init_script(GIS_MOCK)
    pg.add_init_script(CLOCK_OFFSET)
    if init:
        pg.add_init_script(init)
    if clock:  # fake timers that keep running; run_for() jumps to a Drive request deadline
        pg.clock.install()
    if covers:
        # A same-origin static file without the app: the cache is filled before its first render.
        pg.goto(f'{base}/icons/icon.svg', wait_until='load')
        for item_id, (content, version) in covers.items():
            put_cover(pg, item_id, content, version)
    pg.goto(f'{base}/index.html', wait_until='load')
    if google:
        return ctx, pg
    pg.wait_for_function("document.getElementById('sync-status-label').textContent !== ''")
    if settle:
        wait_idle(pg)
    return ctx, pg


def label(pg):
    return pg.evaluate("document.getElementById('sync-status-label').textContent")


def put_cover(pg, item_id, name, version=None):
    """Stores the fixture photo(name) in the app's cover cache, like saveCoverBlob() does: key
    relative to the app (index.html at the served root), version URI-encoded in X-Cover-Version."""
    pg.evaluate("""async ([id, b64, version, base]) => {
      const cache = await caches.open('plattenregal-covers-v1');
      const headers = { 'Content-Type': 'image/jpeg' };
      if (version !== null) headers['X-Cover-Version'] = encodeURIComponent(version);
      const bytes = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
      await cache.put(new URL(`./_local_covers/${encodeURIComponent(id)}.jpg`, base + '/').href,
        new Response(new Blob([bytes], { type: 'image/jpeg' }), { headers }));
    }""", [item_id, base64.b64encode(photo(name)).decode('ascii'), version, base])


# Reports a fixture photo by its name; other short content as text, other images (e.g. a JPEG
# from the photo input) as 'image without a fixture name'.
FIXTURE_NAME_JS = ("(text) => { const m = /fixture:([^;]+);/.exec(text);"
                   " return m ? m[1] : (text.length < 64 ? text : 'image without a fixture name'); }")


def cached_cover(pg, item_id):
    """{text, version} of the cover cache entry (the app URI-encodes the header), or None."""
    return pg.evaluate("""async ([id, base]) => {
      const cache = await caches.open('plattenregal-covers-v1');
      const resp = await cache.match(new URL(`./_local_covers/${encodeURIComponent(id)}.jpg`, base + '/').href);
      const header = resp && resp.headers.get('X-Cover-Version');
      const name = """ + FIXTURE_NAME_JS + """;
      return resp ? { text: name(await resp.text()), version: header ? decodeURIComponent(header) : null } : null;
    }""", [item_id, base])


def shown_cover(pg, item_id):
    """What the item's card shows: the fixture name (or content) of an own photo (blob URL), the
    URL of an official cover, None without an image. The <img> must decode: a broken image is
    reported as 'broken image', not as a removed cover."""
    return pg.evaluate("""async (id) => {
      const img = document.querySelector(`.media-card [data-cover-item="${id}"] img`);
      if (!img) return null;
      const src = img.getAttribute('src');
      const decoded = await Promise.race([img.decode().then(() => true, () => false),
                                         new Promise((r) => setTimeout(() => r(false), 3000))]);
      if (!decoded) return 'broken image';
      if (!src.startsWith('blob:')) return src;
      const name = """ + FIXTURE_NAME_JS + """;
      try { return name(await (await fetch(src)).text()); } catch { return 'revoked blob URL'; }
    }""", item_id)


def wait_shown(pg, item_id, expected):
    return wait_py(pg, lambda: shown_cover(pg, item_id) == expected)


def wait_js(pg, js, timeout=5000):
    """Waits for a page condition; a timeout is reported by the caller's check()."""
    try:
        pg.wait_for_function(js, timeout=timeout)
        return True
    except Exception:
        return False


def wait_py(pg, cond, timeout=5.0):
    """Waits for a condition on the fake Drive (requests are answered on this thread)."""
    end = time.time() + timeout
    while time.time() < end:
        if cond():
            return True
        pg.wait_for_timeout(25)
    return cond()


def wait_idle(pg):
    """Waits until the badge leaves the busy states, then lets queued UI updates run. A badge
    that stays busy fails the scenario."""
    if not wait_js(pg, f"!{json.dumps(BUSY)}.includes(document.getElementById('sync-status-label').textContent)"):
        check(False, f'sync settled (badge stays {label(pg)!r})')
    pg.wait_for_timeout(50)


def quiet(pg):
    """For assertions that something does NOT happen: no end state to wait for."""
    pg.wait_for_timeout(300)


def wait_label(pg, text):
    return wait_js(pg, f"document.getElementById('sync-status-label').textContent === {json.dumps(text)}")


def ls(pg, key):
    raw = pg.evaluate(f'localStorage.getItem({json.dumps(key)})')
    return json.loads(raw) if raw else None


def baseline(pg):
    s = ls(pg, SETTINGS_KEY) or {}
    return (s.get('lastRemoteModifiedTime'), s.get('lastSyncedLocalUpdatedAt'))


def local_stamp(pg):
    return (ls(pg, CATALOG_KEY) or {}).get('updatedAt')


def conflict_open(pg):
    return pg.evaluate("document.getElementById('conflict-modal').open")


def wait_conflict(pg):
    return wait_js(pg, "document.getElementById('conflict-modal').open")


def conflict_text(pg):
    return pg.evaluate("document.getElementById('conflict-reason').textContent")


def conflict_summary(pg):
    return ' '.join(pg.evaluate("document.getElementById('conflict-summary').textContent").split())


def primary_conflict_button(pg):
    return pg.evaluate("document.querySelector('#conflict-modal .modal-footer .btn-primary').id")


def conflict_button_classes(pg):
    return pg.evaluate("""() => Object.fromEntries(['btn-conflict-remote', 'btn-conflict-local']
      .map((id) => [id, document.getElementById(id).className]))""")


def toasts(pg):
    return pg.locator('.toast').all_text_contents()


def wait_toast(pg, text):
    return wait_js(pg, f"[...document.querySelectorAll('.toast')].some((t) => t.textContent === {json.dumps(text)})")


def cards(pg):
    return pg.locator('.media-card').count()


def wait_cards(pg, n):
    return wait_js(pg, f"document.querySelectorAll('.media-card').length === {n}")


def resume(pg):
    pg.evaluate("document.dispatchEvent(new Event('visibilitychange'))")


edit_counter = [0]


def edit_locally(pg):
    """A real catalog edit: new notes for the first item in the media dialog (new updatedAt,
    schedules an auto-push). Selecting a sorting is not a catalog change (issue #10)."""
    before = local_stamp(pg)
    edit_counter[0] += 1
    pg.click('.media-card')
    wait_js(pg, "document.getElementById('media-modal').open")
    pg.fill('#field-notes', f'local edit {edit_counter[0]}')
    pg.click('#btn-save-media')
    wait_js(pg, "!document.getElementById('media-modal').open")
    wait_js(pg, f"JSON.parse(localStorage.getItem({json.dumps(CATALOG_KEY)})).updatedAt !== {json.dumps(before)}")
    return local_stamp(pg)


def active_pill(pg):
    return pg.evaluate("document.querySelector('.sort-pill.active')?.dataset.sortId || null")


def setting(pg, key):
    return (ls(pg, SETTINGS_KEY) or {}).get(key)


def reload(pg):
    pg.reload(wait_until='load')
    pg.wait_for_function("document.getElementById('sync-status-label').textContent !== ''")
    wait_idle(pg)


def download_text(pg, button):
    with pg.expect_download() as info:
        pg.click(button)
    with open(info.value.path(), encoding='utf-8') as fh:
        return fh.read()


def rules_sorting(sid, name):
    return {'id': sid, 'name': name, 'type': 'rules', 'builtin': False, 'description': name,
            'groupBy': 'none', 'criteria': [{'field': 'year', 'direction': 'desc'}]}


SORT_X = rules_sorting('sort-x', 'Sortierung X')
SORT_Y = rules_sorting('sort-y', 'Sortierung Y')


def open_editor(pg):
    pg.click('#btn-add-media')
    wait_js(pg, "document.getElementById('media-modal').open")


def local_artists(pg):
    return [i.get('artist') for i in (ls(pg, CATALOG_KEY) or {}).get('items', [])]


def add_item(pg, artist):
    open_editor(pg)
    pg.fill('#field-artist', artist)
    pg.fill('#field-title', 'New Title')
    pg.click('#btn-save-media')
    wait_js(pg, "!document.getElementById('media-modal').open")


def conflict_with_waiting_sync(b, clock=False):
    """Conflict dialog open while the edit's automatic sync holds the lock (its download held).
    Download 1 (startup) is held for the edit; the startup sync then re-decides (download 2);
    download 3 belongs to the edit's automatic sync."""
    d = FakeDrive(remote=REMOTE_OTHER, modified=M1, hold={'download': [1, 3]})
    ctx, pg = open_page(b, d, {SETTINGS_KEY: BASELINE, TOKEN_KEY: valid_token(), CATALOG_KEY: LOCAL_EDITED},
                        settle=False, clock=clock)
    check(wait_py(pg, lambda: len(d.held) == 1), 'startup download held')
    edit_locally(pg)  # schedules an automatic sync in 1.4 s
    d.release()
    check(wait_conflict(pg), 'conflict dialog')
    check(wait_py(pg, lambda: len(d.held) == 1), 'automatic sync holds the lock (download held)')
    return d, pg


# The other device renamed l0 on Drive; this device opens l0's editor during a manual sync.
REMOTE_RENAMED = {**catalog(U1, 0, 'r'), 'items': [{**item(0, 'l'), 'title': 'DRIVE TITLE'}]}

def manual_sync_with_editor(b):
    d = FakeDrive(remote=REMOTE_RENAMED, modified=M1, hold={'download': 1})
    ctx, pg = open_page(b, d, {SETTINGS_KEY: {**BASELINE, 'autoSync': False}, TOKEN_KEY: valid_token(),
                               CATALOG_KEY: LOCAL_SYNCED})
    pg.click('#btn-sync-status')
    check(wait_py(pg, lambda: len(d.held) == 1), 'download held')
    pg.click('.media-card')
    wait_js(pg, "document.getElementById('media-modal').open")
    d.release()
    wait_idle(pg)
    titles = [i.get('title') for i in (ls(pg, CATALOG_KEY) or {}).get('items', [])]
    check(titles == ['L Title 0'] and baseline(pg) == (M0, U0), f'no pull under the editor ({titles})')
    check(not conflict_open(pg) and not toasts(pg), f'nothing shown over the editor ({toasts(pg)})')
    return d, pg


# The sync's own success messages (the pull message ends with the item count).
SYNC_SUCCESS = (
    'Katalog auf Google Drive gespeichert.',
    'Katalog von Google Drive aktualisiert (',
    'Ordner /Plattenregal/catalog.json auf Google Drive angelegt.',
    UP_TO_DATE,
    'Google-Drive-Version übernommen.',
)


def success_toasts(pg):
    return [t for t in toasts(pg) if t.startswith(SYNC_SUCCESS)]


# Own cover photos (issue #9): coverUpdatedAt versions and the cover cache.
CV1 = '2026-11-20T12:00:00.000Z'  # version of an own photo at the last sync
CV2 = '2026-12-03T09:30:00.000Z'  # version after the other device replaced or removed it
STRIPPED = object()               # no coverUpdatedAt key: written by a client before schema v4
MANUAL = {**BASELINE, 'autoSync': False}


def own_photo(i, prefix, drive_id, version, **extra):
    it = {**item(i, prefix), 'hasLocalCover': True, 'coverDriveFileId': drive_id, **extra}
    if version is not STRIPPED:
        it['coverUpdatedAt'] = version
    return it


def cover_catalog(updated_at, items, schema=4):
    return {'schemaVersion': schema, 'updatedAt': updated_at, 'revision': 4, 'items': items}


def pull_toast(n):
    return f'Katalog von Google Drive aktualisiert ({n} Medium).' if n == 1 else f'Katalog von Google Drive aktualisiert ({n} Medien).'


def local_item(pg, item_id):
    return next((i for i in (ls(pg, CATALOG_KEY) or {}).get('items', []) if i.get('id') == item_id), None)


def set_photo_and_save(pg, item_id):
    """Opens the item's editor, picks a new photo and saves (waits only for the save click)."""
    pg.click(f'.media-card[data-item-id="{item_id}"]')
    wait_js(pg, "document.getElementById('media-modal').open")
    pg.set_input_files('#media-photo-input', files=[{'name': 'cover.png', 'mimeType': 'image/png', 'buffer': tiny_png()}])
    wait_js(pg, "document.getElementById('media-ai-status').textContent.startsWith('Foto bereit')")
    pg.click('#btn-save-media')


def edit_notes(pg, item_id, notes):
    pg.click(f'.media-card[data-item-id="{item_id}"]')
    wait_js(pg, "document.getElementById('media-modal').open")
    pg.fill('#field-notes', notes)
    pg.click('#btn-save-media')
    wait_js(pg, "!document.getElementById('media-modal').open")


# Holds Cache.delete() at the CLOCK_OFFSET gate (evaluate must not return the pending promise).
HOLD_CACHE_DELETES = "() => { window.__cacheDeleteGate = new Promise((r) => { window.__openCacheDeletes = r; }); }"
OPEN_CACHE_DELETES = "() => { window.__openCacheDeletes(); window.__cacheDeleteGate = null; }"

SESSION_ONLY = ('Foto ist nur für diese Sitzung gespeichert und noch nicht auf Google Drive – '
                'vor dem Neuladen online synchronisieren.')

# A Cache API that opens but cannot store (e.g. quota): put() rejects while __failCachePut is set.
FAILING_CACHE_PUT = """
(() => {
  const realPut = Cache.prototype.put;
  Cache.prototype.put = function (...args) {
    return window.__failCachePut
      ? Promise.reject(new DOMException('Quota exceeded', 'QuotaExceededError'))
      : realPut.apply(this, args);
  };
})();
"""

# Holds createImageBitmap() (the decode check of a downloaded photo) while window.__decodeGate is
# a pending promise: the download has finished, but nothing is cached or shown yet.
DECODE_GATE = """
(() => {
  const real = window.createImageBitmap.bind(window);
  window.createImageBitmap = (...args) => (window.__decodeGate || Promise.resolve()).then(() => real(...args));
})();
"""
HOLD_DECODES = "() => { window.__decodeGate = new Promise((r) => { window.__openDecodes = r; }); }"
OPEN_DECODES = "() => { window.__openDecodes(); window.__decodeGate = null; }"

# Delays the answer of Cache.match() calls made while window.__matchGate is a pending promise:
# each reads the entry at call time (a cache read that started then) and answers when the gate
# opens. window.__heldMatches counts them. Calls after STOP_HOLDING_MATCHES are not held.
MATCH_GATE = """
(() => {
  const real = Cache.prototype.match;
  window.__heldMatches = 0;
  Cache.prototype.match = function (...args) {
    const gate = window.__matchGate;
    const result = real.apply(this, args);
    if (!gate) return result;
    window.__heldMatches++;
    return gate.then(() => result);
  };
})();
"""
HOLD_MATCHES = "() => { window.__matchGate = new Promise((r) => { window.__openMatches = r; }); }"
STOP_HOLDING_MATCHES = "() => { window.__matchGate = null; }"
OPEN_MATCHES = "() => { window.__openMatches(); }"

# Makes the next window.__failCatalogWrites writes of the stored catalog fail (storage full).
FAIL_CATALOG_WRITES = """
(() => {
  const realSet = Storage.prototype.setItem;
  window.__failCatalogWrites = 0;
  Storage.prototype.setItem = function (key, value) {
    if (key === 'plattenregal_catalog_v2' && window.__failCatalogWrites > 0) {
      window.__failCatalogWrites--;
      throw new DOMException('Quota exceeded', 'QuotaExceededError');
    }
    return realSet.call(this, key, value);
  };
})();
"""

# A browser whose Cache API refuses (e.g. private browsing): caches.open() rejects.
NO_CACHE_API = """
(() => {
  window.__cacheOpens = 0;
  CacheStorage.prototype.open = function () {
    window.__cacheOpens++;
    return Promise.reject(new DOMException('The operation is insecure.', 'SecurityError'));
  };
})();
"""


def session_only_photo(b, d, local):
    """A page without a usable Cache API where l0 gets a new photo whose upload fails (503):
    the photo exists only in memory. Returns (page, its coverUpdatedAt)."""
    ctx, pg = open_page(b, d, {SETTINGS_KEY: MANUAL, TOKEN_KEY: valid_token(), CATALOG_KEY: local}, init=NO_CACHE_API)
    d.cover_upload_errors.append(503)
    set_photo_and_save(pg, 'l0')
    check(wait_toast(pg, SESSION_ONLY), f'session-only photo ({toasts(pg)})')
    return pg, (local_item(pg, 'l0') or {}).get('coverUpdatedAt')


def pushed_item(d, item_id):
    return next((i for i in (d.uploaded[-1] if d.uploaded else {}).get('items', []) if i['id'] == item_id), None)


def import_catalog(pg, cat):
    """Imports cat through Settings (confirm() is accepted) and closes Settings again."""
    before = local_stamp(pg)
    pg.click('#btn-open-settings')
    pg.set_input_files('#import-json-input', files=[{
        'name': 'backup.json', 'mimeType': 'application/json', 'buffer': json.dumps(cat).encode('utf-8')}])
    check(wait_py(pg, lambda: local_stamp(pg) != before), 'imported (new stamp)')  # the item count may not change
    pg.evaluate("document.getElementById('settings-modal').close()")
    wait_js(pg, "!document.getElementById('settings-modal').open")


def png(text_chunk=b''):
    """A valid 1x1 PNG, optionally with a tEXt chunk."""
    def chunk(kind, data):
        return struct.pack('>I', len(data)) + kind + data + struct.pack('>I', zlib.crc32(kind + data) & 0xffffffff)
    extra = chunk(b'tEXt', b'Comment\x00' + text_chunk) if text_chunk else b''
    return (b'\x89PNG\r\n\x1a\n' + chunk(b'IHDR', struct.pack('>IIBBBBB', 1, 1, 8, 2, 0, 0, 0)) + extra
            + chunk(b'IDAT', zlib.compress(b'\x00\xff\x00\x00')) + chunk(b'IEND', b''))


def photo(name):
    """A valid image fixture that carries its name: cached_cover() and shown_cover() report it."""
    return png(b'fixture:' + name.encode('ascii') + b';')


def tiny_png():
    """A valid 1x1 PNG for the photo input."""
    return png()


try:
    with sync_playwright() as p:
        launch = {'args': ['--no-proxy-server']}
        if os.path.exists(CHROME):
            launch['executable_path'] = CHROME
        b = p.chromium.launch(**launch)

        with scenario('1. no local edits, Drive newer: pull at startup without a dialog'):
            d = FakeDrive(remote=REMOTE_OTHER, modified=M1)
            ctx, pg = open_page(b, d, {SETTINGS_KEY: BASELINE, TOKEN_KEY: valid_token(), CATALOG_KEY: LOCAL_SYNCED})
            check(not conflict_open(pg), 'no conflict dialog')
            check(cards(pg) == 3, f'remote catalog shown ({cards(pg)} cards)')
            check(local_stamp(pg) == U1, 'local updatedAt equals remote')
            check('Katalog von Google Drive aktualisiert (3 Medien).' in toasts(pg), f'pull toast ({toasts(pg)})')
            check(baseline(pg) == (M1, U1), f'baseline after pull ({baseline(pg)})')
            check(not d.kinds('upload'), 'nothing uploaded')
            check(label(pg) == 'Synchronisiert', f'badge ({label(pg)})')

        with scenario('1b. the pull toast uses the singular for one item'):
            d = FakeDrive(remote=catalog(U1, 1, 'r'), modified=M1)
            ctx, pg = open_page(b, d, {SETTINGS_KEY: BASELINE, TOKEN_KEY: valid_token(), CATALOG_KEY: LOCAL_SYNCED})
            check('Katalog von Google Drive aktualisiert (1 Medium).' in toasts(pg), f'singular toast ({toasts(pg)})')

        with scenario('2. local edits, Drive unchanged: push at startup without a dialog'):
            d = FakeDrive(remote=catalog(U0, 1, 'l'), modified=M0)
            ctx, pg = open_page(b, d, {SETTINGS_KEY: BASELINE, TOKEN_KEY: valid_token(), CATALOG_KEY: LOCAL_EDITED})
            check(not conflict_open(pg), 'no conflict dialog')
            check(not d.kinds('download'), 'no catalog download')
            check([m for m, _ in d.kinds('upload')] == ['PATCH'], f'one PATCH upload ({d.kinds("upload")})')
            check(d.remote.get('updatedAt') == U2 and len(d.remote.get('items', [])) == 2, 'Drive holds the local catalog')
            check(baseline(pg) == (d.modified, U2), f'baseline after push ({baseline(pg)})')
            check(label(pg) == 'Synchronisiert', f'badge ({label(pg)})')
            check(not success_toasts(pg), f'automatic push is silent ({toasts(pg)})')
            uploaded = json.dumps(d.remote)
            check('lastSyncedLocalUpdatedAt' not in uploaded and 'lastRemoteModifiedTime' not in uploaded,
                  'baseline fields not in catalog.json')
            check(set(d.remote) == {'schemaVersion', 'updatedAt', 'revision', 'items', 'shelf', 'sortings'},
                  f'catalog.json keys, no activeSortingId ({sorted(d.remote)})')
            print('2b. a later local edit is auto-pushed')
            stamp = edit_locally(pg)
            check(wait_py(pg, lambda: len(d.uploaded) == 2), f'edit pushed ({d.kinds("upload")})')
            wait_idle(pg)
            check(not conflict_open(pg), 'no conflict dialog after the edit')
            check(baseline(pg) == (d.modified, stamp), f'baseline follows the push ({baseline(pg)})')

        with scenario('3. both changed: conflict dialog, no upload; "Drive-Version übernehmen" sets the baseline'):
            d = FakeDrive(remote=REMOTE_OTHER, modified=M1)
            ctx, pg = open_page(b, d, {SETTINGS_KEY: BASELINE, TOKEN_KEY: valid_token(), CATALOG_KEY: LOCAL_EDITED})
            check(conflict_open(pg) is True, 'conflict dialog open')
            check(REASON_REMOTE in conflict_text(pg), f'reason: remote changed ({conflict_text(pg)})')
            check(primary_conflict_button(pg) == 'btn-conflict-local', 'upload is the primary button')
            check(label(pg) == 'Abgleich nötig', f'badge ({label(pg)})')
            check(not d.kinds('upload'), 'nothing uploaded before the choice')
            check(baseline(pg) == (M0, U0), f'baseline unchanged while undecided ({baseline(pg)})')
            pg.click('#btn-conflict-remote')
            wait_cards(pg, 3)
            check(not conflict_open(pg), 'dialog closed')
            check(cards(pg) == 3, 'remote version shown')
            check(baseline(pg) == (M1, U1), f'baseline after taking the Drive version ({baseline(pg)})')
            check(not d.kinds('upload'), 'still nothing uploaded')

        with scenario('4. conflict closed with Escape: a later auto-push reopens it and never overwrites'):
            d = FakeDrive(remote=REMOTE_OTHER, modified=M1)
            ctx, pg = open_page(b, d, {SETTINGS_KEY: {**BASE_SETTINGS, 'lastRemoteModifiedTime': M0},
                                       TOKEN_KEY: EXPIRED, CATALOG_KEY: LOCAL_EDITED})
            check(not d.log, 'no Drive request at startup with an expired token')
            pg.click('#btn-sync-status')  # reconnect, then sync
            wait_conflict(pg)
            check(conflict_open(pg) is True, 'conflict dialog open after reconnect')
            check(conflict_text(pg) == REASON_NO_BASELINE, f'reason: no baseline ({conflict_text(pg)})')
            check(baseline(pg) == (M0, None), f'opening the dialog sets no baseline ({baseline(pg)})')
            pg.keyboard.press('Escape')
            wait_js(pg, "!document.getElementById('conflict-modal').open")
            check(not conflict_open(pg), 'dialog closed with Escape')
            check(baseline(pg) == (M0, None), f'closing sets no baseline ({baseline(pg)})')
            edit_locally(pg)
            wait_conflict(pg)
            wait_idle(pg)
            check(not d.kinds('upload'), f'remote catalog not overwritten ({d.kinds("upload")})')
            check(conflict_open(pg) is True, 'conflict dialog open again')
            check(d.remote.get('updatedAt') == U1, 'Drive still holds the other device\'s catalog')
            print('4b. "Lokale Version hochladen" pushes and sets the baseline')
            pg.click('#btn-conflict-local')
            wait_toast(pg, 'Katalog auf Google Drive gespeichert.')
            check(len(d.uploaded) == 1 and d.remote.get('updatedAt') == local_stamp(pg), 'local version uploaded')
            check(baseline(pg) == (d.modified, local_stamp(pg)), f'baseline after uploading ({baseline(pg)})')
            check(label(pg) == 'Synchronisiert', f'badge ({label(pg)})')

        with scenario('5. neither changed: metadata only; a tap says it is up to date'):
            d = FakeDrive(remote=catalog(U0, 1, 'l'), modified=M0)
            ctx, pg = open_page(b, d, {SETTINGS_KEY: BASELINE, TOKEN_KEY: valid_token(), CATALOG_KEY: LOCAL_SYNCED})
            check(len(d.kinds('meta')) >= 1, f'metadata requested ({d.log})')
            check(not d.kinds('download'), 'no catalog download')
            check(not d.kinds('upload'), 'no upload')
            check(not conflict_open(pg), 'no conflict dialog')
            check(label(pg) == 'Synchronisiert', f'badge ({label(pg)})')
            check(baseline(pg) == (M0, U0), 'baseline unchanged')
            check(not toasts(pg), f'automatic no-op is silent ({toasts(pg)})')
            pg.click('#btn-sync-status')
            check(wait_toast(pg, UP_TO_DATE), f'interactive no-op toast ({toasts(pg)})')
            check(not d.kinds('download') and not d.kinds('upload'), 'still no transfer')

        with scenario('6. no baseline, equal updatedAt: adopt the baseline without upload'):
            d = FakeDrive(remote=catalog(U0, 1, 'l'), modified=M0)
            ctx, pg = open_page(b, d, {SETTINGS_KEY: {**BASE_SETTINGS, 'lastRemoteModifiedTime': M0},
                                       TOKEN_KEY: valid_token(), CATALOG_KEY: LOCAL_SYNCED})
            check(not d.kinds('upload') and not conflict_open(pg), 'no upload, no dialog')
            check(baseline(pg) == (M0, U0), f'baseline adopted ({baseline(pg)})')

        with scenario('7. "Lokalen Katalog leeren" resets the device: the next sync pulls without a dialog'):
            d = FakeDrive(remote=catalog(U0, 1, 'l'), modified=M0)
            ctx, pg = open_page(b, d, {SETTINGS_KEY: BASELINE, TOKEN_KEY: valid_token(), CATALOG_KEY: LOCAL_SYNCED})
            check(label(pg) == 'Synchronisiert', f'synced at startup ({label(pg)})')
            pg.click('#btn-open-settings')
            pg.click('#btn-clear-local')  # confirm() is accepted; the settings dialog closes itself
            wait_cards(pg, 0)
            check(cards(pg) == 0, 'local catalog cleared')
            check(baseline(pg) == (None, None), f'baseline cleared ({baseline(pg)})')
            pg.evaluate('window.__nowOffset = 61000')
            resume(pg)
            wait_cards(pg, 1)
            wait_idle(pg)
            check(not d.kinds('upload'), f'nothing uploaded ({d.kinds("upload")})')
            check(not conflict_open(pg), 'no conflict dialog')
            check(cards(pg) == 1 and len(d.remote.get('items', [])) == 1, 'Drive catalog pulled and intact')
            check(baseline(pg) == (M0, U0), f'baseline after the pull ({baseline(pg)})')

        with scenario('7b. local catalog emptied since the last sync: conflict, Drive version preferred'):
            d = FakeDrive(remote=catalog(U0, 1, 'l'), modified=M0)
            ctx, pg = open_page(b, d, {SETTINGS_KEY: BASELINE, TOKEN_KEY: valid_token(), CATALOG_KEY: catalog(U2, 0, 'l')})
            check(conflict_open(pg) is True, 'conflict dialog instead of a push')
            check(not d.kinds('upload'), f'nothing uploaded ({d.kinds("upload")})')
            check(conflict_text(pg) == 'Der Katalog auf diesem Gerät ist leer, auf Google Drive liegt 1 Medium.',
                  f'reason: emptied ({conflict_text(pg)})')
            check(primary_conflict_button(pg) == 'btn-conflict-remote', 'Drive version is the primary button')

        with scenario('7c. empty local catalog, unchanged since the last sync, Drive newer: pull'):
            d = FakeDrive(remote=REMOTE_OTHER, modified=M1)
            ctx, pg = open_page(b, d, {SETTINGS_KEY: BASELINE, TOKEN_KEY: valid_token(), CATALOG_KEY: catalog(U0, 0, 'l')})
            check(cards(pg) == 3 and not conflict_open(pg) and not d.kinds('upload'), 'pulled without a dialog')

        with scenario('8. auto-sync off: no automatic sync at startup or resume'):
            d = FakeDrive(remote=REMOTE_OTHER, modified=M1)
            ctx, pg = open_page(b, d, {SETTINGS_KEY: {**BASELINE, 'autoSync': False}, TOKEN_KEY: valid_token(),
                                       CATALOG_KEY: LOCAL_SYNCED})
            pg.evaluate('window.__nowOffset = 120000')
            resume(pg)
            quiet(pg)
            check(not d.log, f'no Drive request ({d.log})')
            check(cards(pg) == 1, 'local catalog kept')

        with scenario('9. startup with an expired token: no Drive request'):
            d = FakeDrive(remote=REMOTE_OTHER, modified=M1)
            ctx, pg = open_page(b, d, {SETTINGS_KEY: BASELINE, TOKEN_KEY: EXPIRED, CATALOG_KEY: LOCAL_SYNCED})
            quiet(pg)
            check(not d.log, f'no Drive request ({d.log})')
            check(label(pg) == 'Neu verbinden', f'badge ({label(pg)})')

        with scenario('10. resume: at most once per minute; with a dialog open it waits for the close'):
            d = FakeDrive(remote=catalog(U0, 1, 'l'), modified=M0)
            ctx, pg = open_page(b, d, {SETTINGS_KEY: BASELINE, TOKEN_KEY: valid_token(), CATALOG_KEY: LOCAL_SYNCED})
            n0 = len(d.log)
            check(n0 >= 1, 'startup sync ran')
            resume(pg)
            quiet(pg)
            check(len(d.log) == n0, f'resume within a minute: no request ({d.log[n0:]})')
            pg.evaluate('window.__nowOffset = 61000')
            d.push_from_other_device(REMOTE_OTHER, M1)
            open_editor(pg)
            resume(pg)
            quiet(pg)
            check(len(d.log) == n0, f'resume with an open dialog: no request yet ({d.log[n0:]})')
            check(cards(pg) == 1, 'nothing applied while the editor is open')
            pg.keyboard.press('Escape')  # no second resume: closing the editor runs the deferred sync
            check(wait_cards(pg, 3), f'other device\'s catalog pulled after the editor closed ({cards(pg)} cards)')
            wait_idle(pg)
            check(len(d.kinds('download')) == 1, f'one download ({d.log[n0:]})')
            check(baseline(pg) == (M1, U1), f'baseline after the pull ({baseline(pg)})')
            check('Katalog von Google Drive aktualisiert (3 Medien).' in toasts(pg), f'pull toast ({toasts(pg)})')
            n1 = len(d.log)
            resume(pg)
            quiet(pg)
            check(len(d.log) == n1, 'resume within a minute of the deferred sync: no request')
            edit_locally(pg)
            check(wait_py(pg, lambda: len(d.uploaded) == 1), 'a later edit is pushed, no conflict')
            wait_idle(pg)
            check(not conflict_open(pg), 'no conflict dialog')

        with scenario('11. a trashed catalog.json is treated like a missing file'):
            d = FakeDrive(remote=catalog(U0, 1, 'l'), modified=M0, trashed=True)
            ctx, pg = open_page(b, d, {SETTINGS_KEY: BASELINE, TOKEN_KEY: valid_token(), CATALOG_KEY: LOCAL_SYNCED})
            ups = d.kinds('upload')
            check([m for m, _ in ups] == ['POST'], f'new file created ({ups})')
            check(not any('file-1' in u for _, u in ups), 'trashed file not patched')
            s = ls(pg, SETTINGS_KEY)
            check(s.get('driveFileId') == d.file_id and s.get('driveFileId') != 'file-1', f'new file ID stored ({s.get("driveFileId")})')
            check(baseline(pg) == (d.modified, U0), f'baseline after creating ({baseline(pg)})')

        with scenario('12. a 401 during the push step ends with "Neu verbinden" and no success'):
            d = FakeDrive(remote=catalog(U0, 1, 'l'), modified=M0, upload_status=401)
            ctx, pg = open_page(b, d, {SETTINGS_KEY: BASELINE, TOKEN_KEY: valid_token(), CATALOG_KEY: LOCAL_EDITED})
            check(len(d.kinds('upload')) == 1, 'push attempted')
            check(label(pg) == 'Neu verbinden', f'badge ({label(pg)})')
            check(not toasts(pg), f'no toast ({toasts(pg)})')
            check(baseline(pg) == (M0, U0), f'baseline unchanged ({baseline(pg)})')
            check(ls(pg, TOKEN_KEY) is None, 'token cleared')

        with scenario('13. a 401 on the metadata step of the startup sync: "Neu verbinden", no toast'):
            d = FakeDrive(remote=REMOTE_OTHER, modified=M1, meta_status=401)
            ctx, pg = open_page(b, d, {SETTINGS_KEY: BASELINE, TOKEN_KEY: valid_token(), CATALOG_KEY: LOCAL_SYNCED})
            check(len(d.kinds('meta')) == 1 and not d.kinds('download'), f'stopped at the metadata step ({d.log})')
            check(label(pg) == 'Neu verbinden', f'badge ({label(pg)})')
            check(not toasts(pg), f'no toast ({toasts(pg)})')
            check(cards(pg) == 1 and baseline(pg) == (M0, U0), 'catalog and baseline unchanged')

        with scenario('14. no baseline, non-empty local, empty Drive catalog: push without a dialog'):
            d = FakeDrive(remote=catalog(U1, 0, 'r'), modified=M1)
            ctx, pg = open_page(b, d, {SETTINGS_KEY: BASE_SETTINGS, TOKEN_KEY: valid_token(), CATALOG_KEY: LOCAL_SYNCED})
            check([m for m, _ in d.kinds('upload')] == ['PATCH'], f'one PATCH ({d.kinds("upload")})')
            check(not conflict_open(pg), 'no conflict dialog')
            check(len(d.remote.get('items', [])) == 1, 'Drive holds the local catalog')
            check(baseline(pg) == (d.modified, U0), f'baseline after push ({baseline(pg)})')

        with scenario('15. local edit while the startup download is held: no pull, conflict, edit kept'):
            d = FakeDrive(remote=REMOTE_OTHER, modified=M1, hold={'download': 1})
            ctx, pg = open_page(b, d, {SETTINGS_KEY: BASELINE, TOKEN_KEY: valid_token(), CATALOG_KEY: LOCAL_SYNCED}, settle=False)
            check(wait_py(pg, lambda: len(d.held) == 1), 'download held')
            stamp = edit_locally(pg)
            d.release()
            wait_conflict(pg)
            wait_idle(pg)
            check(conflict_open(pg) is True, 'conflict dialog')
            check(cards(pg) == 1, f'remote catalog not applied ({cards(pg)} cards)')
            check(local_stamp(pg) == stamp, 'local edit kept')
            check(not d.kinds('upload'), 'nothing uploaded')
            check(baseline(pg) == (M0, U0), f'baseline unchanged ({baseline(pg)})')

        with scenario('16. pull found while the editor is open: applied right after it closes'):
            d = FakeDrive(remote=REMOTE_OTHER, modified=M1, hold={'download': 1})
            ctx, pg = open_page(b, d, {SETTINGS_KEY: BASELINE, TOKEN_KEY: valid_token(), CATALOG_KEY: LOCAL_SYNCED}, settle=False)
            check(wait_py(pg, lambda: len(d.held) == 1), 'download held')
            open_editor(pg)
            d.release()
            wait_idle(pg)
            check(pg.evaluate("document.getElementById('media-modal').open") is True, 'editor still open')
            check(cards(pg) == 1 and baseline(pg) == (M0, U0), 'pull not applied while the editor is open')
            check(not toasts(pg), f'no toast yet ({toasts(pg)})')
            pg.keyboard.press('Escape')
            check(wait_cards(pg, 3), f'pull applied after the editor closed ({cards(pg)} cards)')
            wait_idle(pg)
            check(baseline(pg) == (M1, U1), f'baseline after the pull ({baseline(pg)})')
            check(wait_toast(pg, 'Katalog von Google Drive aktualisiert (3 Medien).'), f'pull toast ({toasts(pg)})')

        with scenario('17. conflict found while the editor is open: dialog opens after it closes'):
            d = FakeDrive(remote=REMOTE_OTHER, modified=M1, hold={'download': 1})
            ctx, pg = open_page(b, d, {SETTINGS_KEY: BASELINE, TOKEN_KEY: valid_token(), CATALOG_KEY: LOCAL_EDITED}, settle=False)
            check(wait_py(pg, lambda: len(d.held) == 1), 'download held')
            open_editor(pg)
            d.release()
            wait_label(pg, 'Abgleich nötig')
            quiet(pg)
            check(not conflict_open(pg), 'no conflict dialog on top of the editor')
            check(label(pg) == 'Abgleich nötig', f'badge ({label(pg)})')
            pg.keyboard.press('Escape')
            check(wait_conflict(pg), 'conflict dialog after the editor closed')
            check(not d.kinds('upload'), 'nothing uploaded')

        with scenario('18. local edit while the push is held: follow-up push, baseline = pushed snapshot'):
            d = FakeDrive(remote=catalog(U0, 1, 'l'), modified=M0, hold={'upload': 1})
            ctx, pg = open_page(b, d, {SETTINGS_KEY: BASELINE, TOKEN_KEY: valid_token(), CATALOG_KEY: LOCAL_EDITED}, settle=False)
            check(wait_py(pg, lambda: len(d.held) == 1), 'upload held')
            stamp = edit_locally(pg)
            d.release()
            check(wait_py(pg, lambda: len(d.uploaded) == 2), f'follow-up push ({len(d.uploaded)} uploads)')
            wait_idle(pg)
            check(d.uploaded[0].get('updatedAt') == U2, 'first upload is the snapshot the decision was made on')
            check(d.uploaded[-1].get('updatedAt') == stamp == local_stamp(pg), 'second upload carries the edit')
            check(baseline(pg) == (d.modified, stamp), f'baseline after the follow-up push ({baseline(pg)})')
            check(not conflict_open(pg), 'no conflict dialog')

        with scenario('19. "Lokale Version hochladen" never overwrites a remote version the dialog did not show'):
            d = FakeDrive(remote=REMOTE_OTHER, modified=M1)
            ctx, pg = open_page(b, d, {SETTINGS_KEY: BASELINE, TOKEN_KEY: valid_token(), CATALOG_KEY: LOCAL_EDITED})
            check(conflict_open(pg) is True, 'conflict dialog open')
            d.push_from_other_device(catalog(U3, 4, 'r'), M2)
            pg.click('#btn-conflict-local')
            wait_js(pg, "document.getElementById('conflict-summary').textContent.includes('4 Medien')")
            wait_idle(pg)
            check(not d.kinds('upload'), f'no PATCH over the unseen version ({d.kinds("upload")})')
            check(conflict_open(pg) is True, 'conflict dialog open again')
            check('4 Medien' in conflict_summary(pg), f'dialog shows the new Drive version ({conflict_summary(pg)})')
            check(baseline(pg) == (M0, U0), f'baseline unchanged ({baseline(pg)})')
            check(setting(pg, 'pendingPushStamps') == [],
                  f'the refused attempt sent nothing: its entry is gone ({setting(pg, "pendingPushStamps")})')
            pg.click('#btn-conflict-local')
            wait_toast(pg, 'Katalog auf Google Drive gespeichert.')
            check(len(d.uploaded) == 1 and d.remote.get('updatedAt') == U2, 'upload after the new version was shown')
            check(setting(pg, 'pendingPushStamps') == [], f'no entry left ({setting(pg, "pendingPushStamps")})')

        with scenario('20. "Trennen" while "Lokale Version hochladen" is uploading'):
            d = FakeDrive(remote=REMOTE_OTHER, modified=M1, hold={'upload': 1})
            ctx, pg = open_page(b, d, {SETTINGS_KEY: BASELINE, TOKEN_KEY: valid_token(), CATALOG_KEY: LOCAL_EDITED})
            check(conflict_open(pg) is True, 'conflict dialog open')
            pg.click('#btn-conflict-local')
            check(wait_py(pg, lambda: len(d.held) == 1), 'upload held')
            pg.click('#btn-open-settings')
            pg.click('#btn-gdrive-disconnect')
            wait_label(pg, 'Drive getrennt')
            d.release()
            quiet(pg)
            s = ls(pg, SETTINGS_KEY)
            check(all(s.get(k) is None for k in ('driveFileId', 'driveFolderId', 'driveCoversFolderId',
                                                  'lastRemoteModifiedTime', 'lastSyncedLocalUpdatedAt')),
                  f'settings stay unlinked ({s})')
            check(label(pg) == 'Drive getrennt', f'badge ({label(pg)})')
            check(not success_toasts(pg), f'no success toast ({toasts(pg)})')

        with scenario('21. no network: automatic sync shows "Offline" silently, a tap explains in German'):
            d = FakeDrive(remote=REMOTE_OTHER, modified=M1, offline=True)
            ctx, pg = open_page(b, d, {SETTINGS_KEY: BASELINE, TOKEN_KEY: valid_token(), CATALOG_KEY: LOCAL_SYNCED})
            check(len(d.log) >= 1, 'startup sync tried')
            check(label(pg) == 'Offline' and 'sync-warn' in pg.evaluate("document.getElementById('btn-sync-status').className"),
                  f'badge Offline/warn ({label(pg)})')
            check(not toasts(pg), f'no toast ({toasts(pg)})')
            pg.click('#btn-sync-status')
            check(wait_toast(pg, 'Keine Verbindung zu Google Drive.'), f'German toast ({toasts(pg)})')
            check(not any('Failed to fetch' in t for t in toasts(pg)), 'no raw fetch error')
            check(ls(pg, TOKEN_KEY) is not None, 'token kept')

        with scenario('22. sync tapped twice while the startup push is held: one upload, then one no-op'):
            d = FakeDrive(remote=catalog(U0, 1, 'l'), modified=M0, hold={'upload': 1})
            ctx, pg = open_page(b, d, {SETTINGS_KEY: BASELINE, TOKEN_KEY: valid_token(), CATALOG_KEY: LOCAL_EDITED}, settle=False)
            check(wait_py(pg, lambda: len(d.held) == 1), 'upload held')
            n0 = len(d.log)
            pg.click('#btn-sync-status')
            pg.click('#btn-sync-status')
            quiet(pg)
            check(len(d.log) == n0, f'taps wait for the running sync ({d.log[n0:]})')
            d.release()
            check(wait_toast(pg, UP_TO_DATE), f'queued sync is a no-op ({toasts(pg)})')
            wait_idle(pg)
            quiet(pg)
            check(len(d.uploaded) == 1, f'one upload only ({len(d.uploaded)})')
            check(toasts(pg).count(UP_TO_DATE) == 1, f'two taps share one sync ({toasts(pg)})')
            check(not conflict_open(pg), 'no conflict dialog')

        with scenario('23. last item deleted while its cover photo uploads: no catalog upload, emptied conflict'):
            with_cover = {**LOCAL_SYNCED, 'items': [{**item(0, 'l'), 'hasLocalCover': True}]}
            d = FakeDrive(remote=catalog(U0, 1, 'l'), modified=M0, hold={'cover': 1})
            ctx, pg = open_page(b, d, {SETTINGS_KEY: BASELINE, TOKEN_KEY: valid_token(), CATALOG_KEY: with_cover})
            check(label(pg) == 'Synchronisiert' and not d.kinds('cover'), f'startup no-op ({d.log})')
            pg.evaluate("""async () => {
              const cache = await caches.open('plattenregal-covers-v1');
              await cache.put(new URL('./_local_covers/l0.jpg', location.href).href,
                new Response(new Blob(['fake-jpeg'], { type: 'image/jpeg' }), { headers: { 'Content-Type': 'image/jpeg' } }));
            }""")
            edit_locally(pg)  # the auto-push first uploads the missing cover photo
            check(wait_py(pg, lambda: len(d.held) == 1), 'cover upload held')
            pg.click('.media-card')
            wait_js(pg, "document.getElementById('media-modal').open")
            pg.click('#btn-delete-media')  # confirm() is accepted
            wait_cards(pg, 0)
            d.release()
            check(wait_conflict(pg), 'conflict dialog')
            wait_idle(pg)
            check(not d.kinds('upload'), f'no catalog upload ({d.kinds("upload")})')
            check(conflict_text(pg) == 'Der Katalog auf diesem Gerät ist leer, auf Google Drive liegt 1 Medium.',
                  f'reason: emptied ({conflict_text(pg)})')
            check(len(d.remote.get('items', [])) == 1, 'Drive catalog intact')

        with scenario('24. conflict choice made while an automatic sync runs waits for it; one upload'):
            d = FakeDrive(remote=REMOTE_OTHER, modified=M1, hold={'download': [1, 3]})
            ctx, pg = open_page(b, d, {SETTINGS_KEY: BASELINE, TOKEN_KEY: valid_token(), CATALOG_KEY: LOCAL_EDITED}, settle=False)
            check(wait_py(pg, lambda: len(d.held) == 1), 'startup download held')
            stamp = edit_locally(pg)  # schedules an automatic sync in 1.4 s
            d.release()
            check(wait_conflict(pg), 'conflict dialog')
            check(wait_py(pg, lambda: len(d.held) == 1), 'automatic sync holds the lock (download held)')
            pg.click('#btn-conflict-local')
            quiet(pg)
            check(not d.kinds('upload'), f'choice waits for the running sync ({d.kinds("upload")})')
            d.release()
            check(wait_toast(pg, 'Katalog auf Google Drive gespeichert.'), f'upload after the sync ({toasts(pg)})')
            wait_idle(pg)
            quiet(pg)
            check(len(d.uploaded) == 1 and d.remote.get('updatedAt') == stamp, f'one upload ({len(d.uploaded)})')
            check(not conflict_open(pg), 'the earlier sync did not reopen the dialog')
            check(label(pg) == 'Synchronisiert', f'badge ({label(pg)})')
            check(baseline(pg) == (d.modified, stamp), f'baseline after the choice ({baseline(pg)})')

        with scenario('25. auto-sync off: an edit during an interactive sync is handled by its retry pass'):
            d = FakeDrive(remote=REMOTE_OTHER, modified=M1, hold={'download': 1})
            ctx, pg = open_page(b, d, {SETTINGS_KEY: {**BASELINE, 'autoSync': False}, TOKEN_KEY: valid_token(),
                                       CATALOG_KEY: LOCAL_SYNCED})
            check(not d.log, 'no automatic sync')
            pg.click('#btn-sync-status')
            check(wait_py(pg, lambda: len(d.held) == 1), 'download held')
            stamp = edit_locally(pg)
            d.release()
            check(wait_conflict(pg), 'retry pass finds the conflict')
            check(cards(pg) == 1 and local_stamp(pg) == stamp, 'edit kept, nothing pulled')
            check(not d.kinds('upload'), 'nothing uploaded')

        with scenario('26. a newer Drive version found while the conflict dialog is open updates it in place'):
            d = FakeDrive(remote=REMOTE_OTHER, modified=M1, hold={'download': 1})
            ctx, pg = open_page(b, d, {SETTINGS_KEY: BASELINE, TOKEN_KEY: valid_token(), CATALOG_KEY: LOCAL_EDITED}, settle=False)
            check(wait_py(pg, lambda: len(d.held) == 1), 'startup download held')
            edit_locally(pg)  # schedules an automatic sync in 1.4 s
            d.release()
            check(wait_conflict(pg), 'conflict dialog')
            check('3 Medien' in conflict_summary(pg), f'shows the first Drive version ({conflict_summary(pg)})')
            pg.evaluate("""() => { window.__conflictCloses = 0;
              document.getElementById('conflict-modal').addEventListener('close', () => { window.__conflictCloses++; }); }""")
            d.push_from_other_device(catalog(U3, 4, 'r'), M2)
            check(wait_js(pg, "document.getElementById('conflict-summary').textContent.includes('4 Medien')"),
                  f'dialog shows the newer Drive version ({conflict_summary(pg)})')
            wait_idle(pg)
            check(conflict_open(pg) is True and pg.evaluate('window.__conflictCloses') == 0, 'updated in place, never closed')
            pg.click('#btn-conflict-local')
            check(wait_toast(pg, 'Katalog auf Google Drive gespeichert.'), 'upload over the version shown')
            check(len(d.uploaded) == 1, f'one upload ({len(d.uploaded)})')

        with scenario('27. "Lokalen Katalog leeren" during a held push: nothing written afterwards'):
            d = FakeDrive(remote=catalog(U0, 1, 'l'), modified=M0, hold={'upload': 1})
            ctx, pg = open_page(b, d, {SETTINGS_KEY: BASELINE, TOKEN_KEY: valid_token(), CATALOG_KEY: LOCAL_EDITED}, settle=False)
            check(wait_py(pg, lambda: len(d.held) == 1), 'upload held')
            pg.click('#btn-open-settings')
            pg.click('#btn-clear-local')  # one confirmation; cleared at once (Rule 1)
            check(cards(pg) == 0 and baseline(pg) == (None, None), 'cleared at once, no baseline')
            d.release()  # the request already sent completes on Drive with the old catalog
            quiet(pg)
            wait_idle(pg)
            check(cards(pg) == 0 and baseline(pg) == (None, None), f'old push wrote nothing locally ({baseline(pg)})')
            check(label(pg) != 'Synchronisiert' and not success_toasts(pg), f'no success ({label(pg)}, {toasts(pg)})')
            check(len(d.uploaded) == 1 and d.uploaded[0].get('items'), 'no empty catalog uploaded')
            check(not [u for m, u in d.failed if '/upload/' in u], f'the clear did not abort the upload in flight ({d.failed})')

        with scenario('28. "Drive-Version übernehmen" waiting for a sync, then "Trennen": nothing applied'):
            d = FakeDrive(remote=REMOTE_OTHER, modified=M1, hold={'download': [1, 3]})
            ctx, pg = open_page(b, d, {SETTINGS_KEY: BASELINE, TOKEN_KEY: valid_token(), CATALOG_KEY: LOCAL_EDITED}, settle=False)
            check(wait_py(pg, lambda: len(d.held) == 1), 'startup download held')
            edit_locally(pg)  # schedules an automatic sync in 1.4 s
            d.release()
            check(wait_conflict(pg), 'conflict dialog')
            check(wait_py(pg, lambda: len(d.held) == 1), 'automatic sync holds the lock (download held)')
            pg.click('#btn-conflict-remote')
            pg.click('#btn-open-settings')
            pg.click('#btn-gdrive-disconnect')
            wait_label(pg, 'Drive getrennt')
            d.release()
            quiet(pg)
            s = ls(pg, SETTINGS_KEY)
            check(all(s.get(k) is None for k in ('driveFileId', 'driveFolderId', 'driveCoversFolderId',
                                                  'lastRemoteModifiedTime', 'lastSyncedLocalUpdatedAt')),
                  f'settings stay unlinked ({s})')
            check(cards(pg) == 2, f'Drive version not applied ({cards(pg)} cards)')
            check(not success_toasts(pg), f'no success toast ({toasts(pg)})')

        with scenario('29. "Drive-Version übernehmen" waits for a sync; an item added meanwhile survives'):
            d, pg = conflict_with_waiting_sync(b)
            pg.click('#btn-conflict-remote')
            add_item(pg, 'NEW ARTIST')
            d.release()
            check(wait_conflict(pg), 'conflict dialog shown again')
            wait_idle(pg)
            check('NEW ARTIST' in local_artists(pg), f'new item kept ({local_artists(pg)})')
            check('Google-Drive-Version übernommen.' not in toasts(pg), f'Drive version not applied ({toasts(pg)})')
            check(REASON_REMOTE in conflict_text(pg) and 'Lokal: 3 Medien' in conflict_summary(pg),
                  f'dialog shows the current local catalog ({conflict_summary(pg)})')
            check(not d.uploaded, f'nothing uploaded ({len(d.uploaded)})')

        with scenario('30. "Drive-Version übernehmen" waits; an editor open when it runs keeps its state'):
            d, pg = conflict_with_waiting_sync(b)
            pg.click('#btn-conflict-remote')
            open_editor(pg)
            d.release()
            wait_label(pg, 'Abgleich nötig')
            quiet(pg)
            check(pg.evaluate("document.getElementById('media-modal').open") is True, 'editor still open')
            check(cards(pg) == 2 and not conflict_open(pg), 'Drive version not applied under the editor')
            check('Google-Drive-Version übernommen.' not in toasts(pg), f'no success toast ({toasts(pg)})')
            check(label(pg) == 'Abgleich nötig', f'badge keeps "Abgleich nötig" while held back ({label(pg)})')
            pg.keyboard.press('Escape')
            check(wait_conflict(pg), 'conflict dialog after the editor closed')
            check(cards(pg) == 2, 'local catalog kept')

        with scenario('31. "Lokalen Katalog leeren" while a pull download is held: nothing written afterwards'):
            d = FakeDrive(remote=REMOTE_OTHER, modified=M1, hold={'download': 1})
            ctx, pg = open_page(b, d, {SETTINGS_KEY: BASELINE, TOKEN_KEY: valid_token(), CATALOG_KEY: LOCAL_SYNCED}, settle=False)
            check(wait_py(pg, lambda: len(d.held) == 1), 'pull download held')
            pg.click('#btn-open-settings')
            pg.click('#btn-clear-local')  # one confirmation; cleared at once (Rule 1)
            check(cards(pg) == 0 and baseline(pg) == (None, None), 'cleared at once, no baseline')
            check(len(confirm_log) == 1, f'asked once ({confirm_log})')
            d.release()
            quiet(pg)
            wait_idle(pg)
            check(cards(pg) == 0 and baseline(pg) == (None, None), f'old sync wrote nothing ({cards(pg)} cards, {baseline(pg)})')
            check(not success_toasts(pg), f'no success toast ({toasts(pg)})')
            check(label(pg) != 'Synchronisiert', f'badge ({label(pg)})')
            pg.evaluate('window.__nowOffset = 61000')
            resume(pg)
            check(wait_cards(pg, 3), f'next sync pulls ({cards(pg)} cards)')

        with scenario('32. "Lokalen Katalog leeren" while a conflict download is held: no empty upload'):
            d = FakeDrive(remote=REMOTE_OTHER, modified=M1, hold={'download': 1})
            ctx, pg = open_page(b, d, {SETTINGS_KEY: BASELINE, TOKEN_KEY: valid_token(), CATALOG_KEY: LOCAL_EDITED}, settle=False)
            check(wait_py(pg, lambda: len(d.held) == 1), 'conflict download held')
            pg.click('#btn-open-settings')
            pg.click('#btn-clear-local')  # confirm() is accepted; the clear waits for the sync
            d.release()
            wait_cards(pg, 0)
            wait_idle(pg)
            closed = not conflict_open(pg)
            if not closed:  # only reachable if the old conflict survived the clear
                pg.click('#btn-conflict-local')
                quiet(pg)
            check(closed, 'conflict about the cleared catalog closed')
            check(not d.uploaded, f'no upload of the empty catalog ({len(d.uploaded)})')
            check(cards(pg) == 0 and baseline(pg) == (None, None), f'cleared, no baseline ({baseline(pg)})')
            check(label(pg) != 'Abgleich nötig', f'badge ({label(pg)})')
            pg.evaluate('window.__nowOffset = 61000')
            resume(pg)
            check(wait_cards(pg, 3), f'next sync pulls from Drive ({cards(pg)} cards)')
            wait_idle(pg)
            check(not d.uploaded and not conflict_open(pg), 'pulled without upload or dialog')
            check(baseline(pg) == (M1, U1), f'baseline after the pull ({baseline(pg)})')

        with scenario('33. Drive file changes between metadata and download: content discarded, read again'):
            d = FakeDrive(remote=REMOTE_OTHER, modified=M1, hold={'download': 1})
            ctx, pg = open_page(b, d, {SETTINGS_KEY: BASELINE, TOKEN_KEY: valid_token(), CATALOG_KEY: LOCAL_SYNCED}, settle=False)
            check(wait_py(pg, lambda: len(d.held) == 1), 'download held after the metadata said M1')
            d.push_from_other_device(catalog(U3, 4, 'r'), M2)  # the held download answers with this
            d.release()
            check(wait_cards(pg, 4), f'newest catalog pulled ({cards(pg)} cards)')
            wait_idle(pg)
            check(len(d.kinds('download')) == 2, f'downloaded again ({len(d.kinds("download"))} downloads)')
            check(baseline(pg) == (M2, U3), f'baseline matches the content ({baseline(pg)})')

        with scenario('34. item deleted while a manual sync downloads: the pull sees the deletion'):
            # The other device added an item; this one deletes l0 while the download is held and
            # its cover cleanup is still pending.
            remote_added = {**catalog(U1, 0, 'r'), 'items': [item(0, 'l'), item(0, 'r')]}
            d = FakeDrive(remote=remote_added, modified=M1, hold={'download': 1})
            ctx, pg = open_page(b, d, {SETTINGS_KEY: {**BASELINE, 'autoSync': False}, TOKEN_KEY: valid_token(),
                                       CATALOG_KEY: LOCAL_SYNCED})
            pg.click('#btn-sync-status')
            check(wait_py(pg, lambda: len(d.held) == 1), 'download held')
            pg.click('.media-card')
            wait_js(pg, "document.getElementById('media-modal').open")
            pg.evaluate('() => { window.__cacheDeleteGate = new Promise((resolve) => { window.__openCacheDelete = resolve; }); }')
            pg.click('#btn-delete-media')  # confirm() is accepted; the cover cleanup waits at the gate
            d.release()
            wait_idle(pg)
            check(not conflict_open(pg), 'nothing shown over the open editor')
            pg.evaluate('window.__openCacheDelete()')
            wait_js(pg, "!document.getElementById('media-modal').open")
            check(wait_conflict(pg), 'conflict instead of a pull, after the editor closed')
            wait_idle(pg)
            ids = [i.get('id') for i in (ls(pg, CATALOG_KEY) or {}).get('items', [])]
            check('l0' not in ids, f'deletion kept ({ids})')
            check('Katalog von Google Drive aktualisiert (2 Medien).' not in toasts(pg), f'no pull ({toasts(pg)})')

        with scenario('35. auto-sync off: a conflict choice deferred by an open editor is rechecked on close'):
            d = FakeDrive(remote=REMOTE_OTHER, modified=M1, hold={'download': 2})
            ctx, pg = open_page(b, d, {SETTINGS_KEY: {**BASELINE, 'autoSync': False}, TOKEN_KEY: valid_token(),
                                       CATALOG_KEY: LOCAL_EDITED})
            pg.click('#btn-sync-status')  # manual sync A
            check(wait_py(pg, lambda: len(d.held) == 1), 'download of sync A held')
            pg.click('#btn-sync-status')  # manual sync B, queued behind A
            d.release()
            check(wait_conflict(pg), 'conflict dialog from sync A')
            check(wait_py(pg, lambda: len(d.held) == 1), 'sync B holds the lock (download held)')
            pg.click('#btn-conflict-remote')  # waits for sync B
            open_editor(pg)
            d.release()
            wait_label(pg, 'Abgleich nötig')
            quiet(pg)
            check(pg.evaluate("document.getElementById('media-modal').open") is True and not conflict_open(pg),
                  'choice deferred while the editor is open')
            check(cards(pg) == 2, 'Drive version not applied')
            pg.keyboard.press('Escape')
            check(wait_conflict(pg), 'rechecked when the editor closed, without auto-sync')
            check(not d.uploaded, 'nothing uploaded')

        with scenario('36. "Jetzt synchronisieren" in Settings, conflict over Settings: Drive version applied'):
            d = FakeDrive(remote=REMOTE_OTHER, modified=M1)
            ctx, pg = open_page(b, d, {SETTINGS_KEY: {**BASELINE, 'autoSync': False}, TOKEN_KEY: valid_token(),
                                       CATALOG_KEY: LOCAL_EDITED})
            pg.click('#btn-open-settings')
            pg.click('#btn-gdrive-sync-now')
            check(wait_conflict(pg), 'conflict dialog over Settings')
            pg.click('#btn-conflict-remote')
            check(wait_cards(pg, 3), f'Drive version applied with Settings open ({cards(pg)} cards)')
            check(wait_toast(pg, 'Google-Drive-Version übernommen.'), f'toast ({toasts(pg)})')
            check(baseline(pg) == (M1, U1), f'baseline ({baseline(pg)})')
            pg.keyboard.press('Escape')  # close Settings
            wait_js(pg, "!document.querySelector('dialog[open]')")
            quiet(pg)
            check(not conflict_open(pg), 'no reopen after Settings closed')
            check(cards(pg) == 3 and not d.uploaded, 'Drive version kept, nothing uploaded')

        with scenario('37. new device, "Mit Google verbinden" in Settings, no-baseline conflict: Drive version applied'):
            d = FakeDrive(remote=REMOTE_OTHER, modified=M1)
            ctx, pg = open_page(b, d, {SETTINGS_KEY: {**BASE_SETTINGS, 'autoSync': False}, CATALOG_KEY: LOCAL_EDITED})
            pg.click('#btn-open-settings')
            pg.click('#btn-gdrive-connect')
            check(wait_conflict(pg), 'conflict dialog over Settings')
            check(conflict_text(pg) == REASON_NO_BASELINE, f'reason: no baseline ({conflict_text(pg)})')
            pg.click('#btn-conflict-remote')
            check(wait_cards(pg, 3), f'Drive version applied with Settings open ({cards(pg)} cards)')
            check(wait_toast(pg, 'Google-Drive-Version übernommen.'), f'toast ({toasts(pg)})')
            check(baseline(pg) == (M1, U1), f'baseline ({baseline(pg)})')
            pg.keyboard.press('Escape')
            wait_js(pg, "!document.querySelector('dialog[open]')")
            quiet(pg)
            check(not conflict_open(pg) and not d.uploaded, 'no reopen, nothing uploaded')

        with scenario('38. deferred manual recheck when the token expired meanwhile: "Neu verbinden"'):
            d = FakeDrive(remote=REMOTE_OTHER, modified=M1, hold={'download': 2})
            ctx, pg = open_page(b, d, {SETTINGS_KEY: {**BASELINE, 'autoSync': False}, TOKEN_KEY: valid_token(),
                                       CATALOG_KEY: LOCAL_EDITED})
            pg.click('#btn-sync-status')  # manual sync A
            check(wait_py(pg, lambda: len(d.held) == 1), 'download of sync A held')
            pg.click('#btn-sync-status')  # manual sync B, queued behind A
            d.release()
            check(wait_conflict(pg), 'conflict dialog from sync A')
            check(wait_py(pg, lambda: len(d.held) == 1), 'sync B holds the lock (download held)')
            pg.click('#btn-conflict-remote')  # waits for sync B
            open_editor(pg)
            d.release()
            wait_label(pg, 'Abgleich nötig')
            n0 = len(d.log)
            pg.evaluate('window.__nowOffset = 7200000')  # the token expires while the editor is open
            pg.keyboard.press('Escape')
            check(wait_label(pg, 'Neu verbinden'), f'badge ({label(pg)})')
            check(len(d.log) == n0 and not conflict_open(pg), 'no request, no dialog')

        with scenario('39. manual sync with an editor opened during the download: pull after it closes'):
            d, pg = manual_sync_with_editor(b)
            pg.keyboard.press('Escape')  # editor cancelled
            check(wait_toast(pg, pull_toast(1)), f'pulled after close ({toasts(pg)})')
            titles = [i.get('title') for i in (ls(pg, CATALOG_KEY) or {}).get('items', [])]
            check(titles == ['DRIVE TITLE'] and baseline(pg) == (M1, U1), f'Drive version applied ({titles})')

        with scenario('40. manual sync with an editor opened during the download: saving it does not overwrite Drive'):
            d, pg = manual_sync_with_editor(b)
            pg.fill('#field-title', 'LOCAL TITLE')
            pg.click('#btn-save-media')
            check(wait_conflict(pg), 'conflict instead of a silent overwrite')
            titles = [i.get('title') for i in (ls(pg, CATALOG_KEY) or {}).get('items', [])]
            check(titles == ['LOCAL TITLE'], f'local edit kept ({titles})')
            check(not d.uploaded and d.remote['items'][0]['title'] == 'DRIVE TITLE', 'Drive version kept')

        with scenario('41. "Lokalen Katalog leeren" while a conflict choice waits: the choice does nothing'):
            d, pg = conflict_with_waiting_sync(b)
            pg.click('#btn-conflict-local')  # queued behind the automatic sync
            pg.click('#btn-open-settings')
            pg.click('#btn-clear-local')
            check(cards(pg) == 0, 'cleared at once')
            d.release()
            quiet(pg)
            wait_idle(pg)
            check(not d.uploaded, f'no upload, least of all an empty one ({len(d.uploaded)})')
            check(not conflict_open(pg) and cards(pg) == 0 and baseline(pg) == (None, None),
                  f'nothing written after the clear ({cards(pg)} cards, {baseline(pg)})')
            pg.evaluate('window.__nowOffset = 61000')
            resume(pg)
            check(wait_cards(pg, 3), f'next sync pulls ({cards(pg)} cards)')
            check(not d.uploaded, 'still nothing uploaded')

        with scenario('42. edit while "Lokale Version hochladen" waits: asked again, no upload (Q20)'):
            d, pg = conflict_with_waiting_sync(b)
            pg.click('#btn-conflict-local')
            add_item(pg, 'NEW ARTIST')
            d.release()
            check(wait_conflict(pg), 'conflict dialog shown again')
            wait_idle(pg)
            check('Lokal: 3 Medien' in conflict_summary(pg), f'current numbers ({conflict_summary(pg)})')
            check(not d.uploaded, f'nothing uploaded ({len(d.uploaded)})')
            check('NEW ARTIST' in local_artists(pg), 'edit kept')

        with scenario('43. Drive changed while the conflict dialog was open: "Drive-Version übernehmen" asks again'):
            d = FakeDrive(remote=REMOTE_OTHER, modified=M1)
            ctx, pg = open_page(b, d, {SETTINGS_KEY: BASELINE, TOKEN_KEY: valid_token(), CATALOG_KEY: LOCAL_EDITED})
            check(conflict_open(pg) and 'Google Drive: 3 Medien' in conflict_summary(pg), 'conflict with 3 Drive items')
            d.push_from_other_device(catalog(U3, 4, 'r'), M2)
            pg.click('#btn-conflict-remote')
            check(wait_js(pg, "document.getElementById('conflict-summary').textContent.includes('Google Drive: 4 Medien')"),
                  f'asked again with the newer Drive version ({conflict_summary(pg)})')
            wait_idle(pg)
            check(cards(pg) == 2 and baseline(pg) == (M0, U0), 'the outdated Drive version was not applied')
            check('Google-Drive-Version übernommen.' not in toasts(pg), f'no success toast ({toasts(pg)})')
            pg.click('#btn-conflict-remote')
            check(wait_cards(pg, 4), f'newer Drive version applied ({cards(pg)} cards)')
            check(baseline(pg) == (M2, U3), f'baseline ({baseline(pg)})')

        with scenario('44. auto-sync turned off while a resume sync waits behind a manual sync: no request'):
            d = FakeDrive(remote=catalog(U0, 1, 'l'), modified=M0, hold={'meta': [2]})
            ctx, pg = open_page(b, d, {SETTINGS_KEY: BASELINE, TOKEN_KEY: valid_token(), CATALOG_KEY: LOCAL_SYNCED})
            check(len(d.kinds('meta')) == 1, 'startup sync ran (no-op)')
            pg.click('#btn-sync-status')  # manual sync; its metadata request is held
            check(wait_py(pg, lambda: len(d.held) == 1), 'manual sync held')
            pg.evaluate('window.__nowOffset = 61000')
            resume(pg)  # automatic sync queued behind the manual one
            pg.click('#btn-open-settings')
            pg.uncheck('#setting-auto-sync')
            pg.click('#btn-save-settings')
            pg.keyboard.press('Escape')
            wait_js(pg, "!document.querySelector('dialog[open]')")
            check(ls(pg, SETTINGS_KEY).get('autoSync') is False, 'auto-sync off')
            n0 = len(d.log)
            d.release()
            check(wait_toast(pg, UP_TO_DATE), f'manual sync finished ({toasts(pg)})')
            quiet(pg)
            wait_idle(pg)
            check(len(d.log) == n0, f'queued automatic run made no request ({d.log[n0:]})')

        with scenario('45. no baseline, equal updatedAt, edit during the download: no false "Synchronisiert"'):
            d = FakeDrive(remote=catalog(U0, 1, 'l'), modified=M0, hold={'download': 1})
            ctx, pg = open_page(b, d, {SETTINGS_KEY: {**BASE_SETTINGS, 'lastRemoteModifiedTime': M0},
                                       TOKEN_KEY: valid_token(), CATALOG_KEY: LOCAL_SYNCED}, settle=False)
            check(wait_py(pg, lambda: len(d.held) == 1), 'download held (adopt-baseline decision pending)')
            edit_locally(pg)
            d.release()
            check(wait_conflict(pg), 'the retry decides with the current catalog: conflict')
            check(conflict_text(pg) == REASON_NO_BASELINE, f'reason: no baseline ({conflict_text(pg)})')
            wait_idle(pg)
            check(label(pg) == 'Abgleich nötig', f'badge ({label(pg)})')
            check(baseline(pg) == (M0, None), f'no baseline adopted ({baseline(pg)})')
            check(not d.uploaded, 'nothing uploaded')

        with scenario('46. sortings dialog open during a held pull: nothing applied under it, pull after close'):
            d = FakeDrive(remote=REMOTE_OTHER, modified=M1, hold={'download': 1})
            ctx, pg = open_page(b, d, {SETTINGS_KEY: BASELINE, TOKEN_KEY: valid_token(), CATALOG_KEY: LOCAL_SYNCED}, settle=False)
            check(wait_py(pg, lambda: len(d.held) == 1), 'pull download held')
            pg.click('#btn-manage-sortings')
            wait_js(pg, "document.getElementById('sort-modal').open")
            d.release()
            wait_idle(pg)
            check(cards(pg) == 1 and baseline(pg) == (M0, U0), f'nothing applied under the sortings dialog ({cards(pg)} cards)')
            check(not toasts(pg), f'no toast ({toasts(pg)})')
            pg.keyboard.press('Escape')
            check(wait_cards(pg, 3), f'pulled after the dialog closed ({cards(pg)} cards)')
            check(wait_toast(pg, 'Katalog von Google Drive aktualisiert (3 Medien).'), f'pull toast ({toasts(pg)})')

        with scenario('47. switching the sorting: no Drive request, same stamp, kept after a reload'):
            local = {**LOCAL_SYNCED, 'sortings': [SORT_X]}
            d = FakeDrive(remote=catalog(U0, 1, 'l'), modified=M0)
            ctx, pg = open_page(b, d, {SETTINGS_KEY: BASELINE, TOKEN_KEY: valid_token(), CATALOG_KEY: local})
            check(active_pill(pg) == 'builtin-shelf', f'starts with "Mein Regal" ({active_pill(pg)})')
            stored = ls(pg, CATALOG_KEY)
            n0 = len(d.log)
            pg.click('.sort-pill[data-sort-id="builtin-artist"]')
            check(active_pill(pg) == 'builtin-artist' and setting(pg, 'activeSortingId') == 'builtin-artist',
                  f'pill switches the view ({active_pill(pg)}, {setting(pg, "activeSortingId")})')
            pg.click('#btn-manage-sortings')
            wait_js(pg, "document.getElementById('sort-modal').open")
            pg.click('.js-activate-sort[data-id="sort-x"]')  # "Aktivieren" in the sortings dialog
            wait_js(pg, "!document.getElementById('sort-modal').open")
            check(active_pill(pg) == 'sort-x' and setting(pg, 'activeSortingId') == 'sort-x',
                  f'sortings dialog switches the view ({active_pill(pg)})')
            pg.wait_for_timeout(1800)  # longer than the auto-sync debounce
            check(len(d.log) == n0, f'no Drive request ({d.log[n0:]})')
            after = ls(pg, CATALOG_KEY)
            check((after.get('updatedAt'), after.get('revision')) == (stored.get('updatedAt'), stored.get('revision')),
                  'catalog updatedAt and revision unchanged')
            check(label(pg) == 'Synchronisiert', f'badge ({label(pg)})')
            reload(pg)
            check(active_pill(pg) == 'sort-x', f'view kept after a reload ({active_pill(pg)})')
            check(not d.uploaded, 'nothing uploaded')

        with scenario('48. saving a sorting is a catalog change: upload, and it becomes this device\'s view'):
            d = FakeDrive(remote=catalog(U0, 1, 'l'), modified=M0)
            ctx, pg = open_page(b, d, {SETTINGS_KEY: BASELINE, TOKEN_KEY: valid_token(), CATALOG_KEY: LOCAL_SYNCED})
            pg.click('#btn-manage-sortings')
            wait_js(pg, "document.getElementById('sort-modal').open")
            pg.fill('#sort-name', 'Neue Sortierung')
            pg.click('#custom-sort-form button[type="submit"]')
            check(wait_py(pg, lambda: len(d.uploaded) == 1), f'saved sorting uploaded ({d.kinds("upload")})')
            new_id = next((s['id'] for s in d.remote.get('sortings', []) if s.get('name') == 'Neue Sortierung'), None)
            check(new_id is not None, 'Drive catalog has the new sorting')
            check('activeSortingId' not in d.remote, 'no activeSortingId in catalog.json')
            check(local_stamp(pg) != U0, 'local updatedAt changed')
            check(setting(pg, 'activeSortingId') == new_id and active_pill(pg) == new_id,
                  f'saved sorting is this device\'s view ({active_pill(pg)})')
            wait_idle(pg)
            pg.click(f'.js-del-sort[data-id="{new_id}"]')  # confirm() is accepted
            check(wait_py(pg, lambda: len(d.uploaded) == 2), f'deletion uploaded ({d.kinds("upload")})')
            check(not any(s.get('id') == new_id for s in d.remote.get('sortings', [])), 'Drive catalog lost the sorting')
            pg.keyboard.press('Escape')
            check(active_pill(pg) == 'builtin-shelf', f'view falls back to "Mein Regal" ({active_pill(pg)})')
            wait_idle(pg)
            check(not conflict_open(pg), 'no conflict dialog')

        with scenario('49. update from schema v2: this device keeps its sorting, no upload, same stamp'):
            v2 = {**LOCAL_SYNCED, 'revision': 5, 'sortings': [SORT_X], 'activeSortingId': 'sort-x'}
            d = FakeDrive(remote=catalog(U0, 1, 'l'), modified=M0)
            ctx, pg = open_page(b, d, {SETTINGS_KEY: BASELINE, TOKEN_KEY: valid_token(), CATALOG_KEY: v2})
            check(active_pill(pg) == 'sort-x', f'same sorting active after the update ({active_pill(pg)})')
            check(setting(pg, 'activeSortingId') == 'sort-x', f'setting holds it ({setting(pg, "activeSortingId")})')
            stored = ls(pg, CATALOG_KEY)
            check('activeSortingId' not in stored and stored.get('schemaVersion') == 4,
                  f'stored catalog migrated ({sorted(stored)})')
            check((stored.get('updatedAt'), stored.get('revision')) == (U0, 5), 'updatedAt and revision unchanged')
            check(not d.uploaded and not d.kinds('download'), f'no upload, no download ({d.log})')
            check(label(pg) == 'Synchronisiert' and baseline(pg) == (M0, U0), f'still in sync ({label(pg)}, {baseline(pg)})')
            reload(pg)
            check(active_pill(pg) == 'sort-x', f'kept after a reload ({active_pill(pg)})')
            print('49b. a view already in the settings wins over the old catalog value')
            ctx, pg = open_page(b, FakeDrive(remote=catalog(U0, 1, 'l'), modified=M0),
                                {SETTINGS_KEY: {**BASELINE, 'activeSortingId': 'builtin-artist'}, TOKEN_KEY: valid_token(),
                                 CATALOG_KEY: v2})
            check(active_pill(pg) == 'builtin-artist', f'settings view kept ({active_pill(pg)})')
            check('activeSortingId' not in ls(pg, CATALOG_KEY), 'stored catalog migrated')

        with scenario('50. a pull keeps this device\'s view; without the viewed sorting it falls back'):
            local = {**LOCAL_SYNCED, 'sortings': [SORT_X, SORT_Y]}
            settings = {**BASELINE, 'activeSortingId': 'sort-x'}
            remote = {**REMOTE_OTHER, 'sortings': [SORT_X, SORT_Y], 'activeSortingId': 'sort-y'}  # older client
            d = FakeDrive(remote=remote, modified=M1)
            ctx, pg = open_page(b, d, {SETTINGS_KEY: settings, TOKEN_KEY: valid_token(), CATALOG_KEY: local})
            check(cards(pg) == 3 and baseline(pg) == (M1, U1), f'pulled ({cards(pg)} cards)')
            check(active_pill(pg) == 'sort-x' and setting(pg, 'activeSortingId') == 'sort-x',
                  f'view unchanged by the pull ({active_pill(pg)})')
            check('activeSortingId' not in ls(pg, CATALOG_KEY), 'pulled catalog stored without activeSortingId')
            print('50b. the viewed sorting was deleted on another device')
            d = FakeDrive(remote={**REMOTE_OTHER, 'sortings': [SORT_Y]}, modified=M1)
            ctx, pg = open_page(b, d, {SETTINGS_KEY: settings, TOKEN_KEY: valid_token(), CATALOG_KEY: local})
            check(cards(pg) == 3, f'pulled ({cards(pg)} cards)')
            check(active_pill(pg) == 'builtin-shelf', f'falls back to "Mein Regal" ({active_pill(pg)})')
            check(setting(pg, 'activeSortingId') is None, 'fallback sticks: setting cleared')

        with scenario('51. JSON export and Konfig-Code carry no view; Markdown exports this device\'s view'):
            ctx, pg = open_page(b, FakeDrive(), {SETTINGS_KEY: {'activeSortingId': 'builtin-artist'},
                                                 CATALOG_KEY: {**LOCAL_SYNCED, 'activeSortingId': 'builtin-recent'}})
            check(active_pill(pg) == 'builtin-artist', f'view from the settings ({active_pill(pg)})')
            pg.click('#btn-open-settings')
            exported = json.loads(download_text(pg, '#btn-export-json'))
            check('activeSortingId' not in exported and exported.get('schemaVersion') == 4,
                  f'JSON export without activeSortingId ({sorted(exported)})')
            md = download_text(pg, '#btn-export-md')
            check('**Aktive Sortierung:** Interpret A–Z' in md, 'Markdown export names this device\'s view')
            pg.evaluate("""() => Object.defineProperty(navigator, 'clipboard', { configurable: true, value: {
              writeText(text) { window.__clip = text; return Promise.resolve(); } } })""")
            pg.click('#btn-copy-config-code')
            wait_js(pg, "typeof window.__clip === 'string'")
            cfg = json.loads(base64.b64decode(pg.evaluate('window.__clip').split(':', 1)[1]).decode('utf-8'))
            check('activeSortingId' not in cfg and 'builtin-artist' not in json.dumps(cfg), f'Konfig-Code without the view ({sorted(cfg)})')

        with scenario('52. a new device and "Lokalen Katalog leeren" start with "Mein Regal"'):
            ctx, pg = open_page(b, FakeDrive(), {})
            check(active_pill(pg) == 'builtin-shelf', f'new device ({active_pill(pg)})')
            pg.click('.sort-pill[data-sort-id="builtin-artist"]')
            check(active_pill(pg) == 'builtin-artist', 'view switched')
            pg.click('#btn-open-settings')
            pg.click('#btn-clear-local')  # confirm() is accepted
            wait_js(pg, "!document.getElementById('settings-modal').open")
            check(active_pill(pg) == 'builtin-shelf', f'after "Lokalen Katalog leeren" ({active_pill(pg)})')
            reload(pg)
            check(active_pill(pg) == 'builtin-shelf', f'also after a reload ({active_pill(pg)})')
            print('52b. "Demo-Sammlung laden" also starts with "Mein Regal"')
            pg.click('.sort-pill[data-sort-id="builtin-artist"]')
            pg.click('#btn-open-settings')
            pg.click('#btn-load-demo')
            wait_js(pg, "!document.getElementById('settings-modal').open")
            check(cards(pg) == 6, f'demo loaded ({cards(pg)} cards)')
            check(active_pill(pg) == 'builtin-shelf' and setting(pg, 'activeSortingId') is None,
                  f'view reset by the demo ({active_pill(pg)})')

        with scenario('53. a JSON import is a catalog change but keeps this device\'s view'):
            local = {**LOCAL_SYNCED, 'sortings': [SORT_X]}
            d = FakeDrive(remote=catalog(U0, 1, 'l'), modified=M0)
            ctx, pg = open_page(b, d, {SETTINGS_KEY: {**BASELINE, 'activeSortingId': 'sort-x'}, TOKEN_KEY: valid_token(),
                                       CATALOG_KEY: local})
            check(active_pill(pg) == 'sort-x', f'viewing sort-x ({active_pill(pg)})')
            v2_export = {**catalog('2026-11-20T10:00:00.000Z', 2, 'i'), 'sortings': [SORT_X, SORT_Y],
                         'activeSortingId': 'sort-y'}
            pg.click('#btn-open-settings')
            pg.set_input_files('#import-json-input', files=[{
                'name': 'plattenregal-v2.json', 'mimeType': 'application/json',
                'buffer': json.dumps(v2_export).encode('utf-8')}])  # confirm() is accepted
            check(wait_cards(pg, 2), f'imported ({cards(pg)} cards)')
            check(active_pill(pg) == 'sort-x' and setting(pg, 'activeSortingId') == 'sort-x',
                  f'view unchanged by the import ({active_pill(pg)})')
            stored = ls(pg, CATALOG_KEY)
            check('activeSortingId' not in stored and stored.get('schemaVersion') == 4, f'stored catalog v4 ({sorted(stored)})')
            check(stored.get('updatedAt') not in (U0, v2_export['updatedAt']), 'import got a new stamp')
            check(wait_py(pg, lambda: len(d.uploaded) == 1), f'import uploaded ({d.kinds("upload")})')
            check(len(d.remote.get('items', [])) == 2 and 'activeSortingId' not in d.remote, 'Drive holds the import without a view')

        with scenario('54. the v2 update cannot write the catalog: the app still renders, captured later'):
            v2 = {**LOCAL_SYNCED, 'sortings': [SORT_X], 'activeSortingId': 'sort-x'}
            # The first catalog write of the page fails (storage full); later writes work.
            block_once = f"""(() => {{
              const realSet = Storage.prototype.setItem;
              let blocked = false;
              Storage.prototype.setItem = function (key, value) {{
                if (key === {json.dumps(CATALOG_KEY)} && !blocked) {{ blocked = true; throw new Error('QuotaExceededError'); }}
                return realSet.call(this, key, value);
              }};
            }})();"""
            ctx, pg = open_page(b, FakeDrive(), {CATALOG_KEY: v2}, init=block_once)
            check(cards(pg) == 1, f'app renders ({cards(pg)} cards)')
            check(active_pill(pg) == 'sort-x', f'view taken over ({active_pill(pg)})')
            check(ls(pg, CATALOG_KEY).get('activeSortingId') == 'sort-x', 'stored v2 value kept for the next start')

        # The next settings write after window.__failSettingsOnce = true throws once (storage full).
        fail_settings_once = f"""(() => {{
          const realSet = Storage.prototype.setItem;
          Storage.prototype.setItem = function (key, value) {{
            if (key === {json.dumps(SETTINGS_KEY)} && window.__failSettingsOnce) {{
              window.__failSettingsOnce = false;
              throw new Error('QuotaExceededError');
            }}
            return realSet.call(this, key, value);
          }};
        }})();"""

        with scenario('55. saving a sorting while the view cannot be stored: catalog saved and uploaded'):
            d = FakeDrive(remote=catalog(U0, 1, 'l'), modified=M0)
            ctx, pg = open_page(b, d, {SETTINGS_KEY: BASELINE, TOKEN_KEY: valid_token(), CATALOG_KEY: LOCAL_SYNCED},
                                init=fail_settings_once)
            pg.click('#btn-manage-sortings')
            wait_js(pg, "document.getElementById('sort-modal').open")
            pg.fill('#sort-name', 'Trotzdem gespeichert')
            pg.evaluate('window.__failSettingsOnce = true')
            pg.click('#custom-sort-form button[type="submit"]')
            check(pg.evaluate('window.__failSettingsOnce') is False, 'the view write failed')
            stored = ls(pg, CATALOG_KEY)
            new_id = next((x['id'] for x in stored.get('sortings', []) if x.get('name') == 'Trotzdem gespeichert'), None)
            check(new_id is not None and stored.get('updatedAt') != U0, 'catalog saved with the new sorting')
            check(wait_py(pg, lambda: len(d.uploaded) == 1), f'and uploaded ({d.kinds("upload")})')
            check(active_pill(pg) == new_id, f'view kept in memory ({active_pill(pg)})')
            check(cards(pg) == 1, f'app keeps rendering ({cards(pg)} cards)')
            print('55b. the startup fallback for a missing sorting cannot be stored: render and sync go on')
            d = FakeDrive(remote=REMOTE_OTHER, modified=M1)
            ctx, pg = open_page(b, d, {SETTINGS_KEY: {**BASELINE, 'activeSortingId': 'sort-gone'}, TOKEN_KEY: valid_token(),
                                       CATALOG_KEY: LOCAL_SYNCED},
                                init=fail_settings_once + 'window.__failSettingsOnce = true;')
            check(pg.evaluate('window.__failSettingsOnce') is False, 'the fallback write failed')
            check(active_pill(pg) == 'builtin-shelf', f'view falls back ({active_pill(pg)})')
            check(cards(pg) == 3 and baseline(pg) == (M1, U1), f'startup sync still pulled ({cards(pg)} cards)')

        # --- issue #7: Drive request deadlines and aborts. pg.clock controls the deadlines
        # (20 s metadata and lookups, 30 s catalog download and upload, 60 s covers). ---
        with scenario('101. automatic sync, metadata never answers: "Offline" after 20 s, no toast, lock free'):
            d = FakeDrive(remote=catalog(U0, 1, 'l'), modified=M0, hold={'meta': [1]})
            ctx, pg = open_page(b, d, {SETTINGS_KEY: BASELINE, TOKEN_KEY: valid_token(), CATALOG_KEY: LOCAL_SYNCED},
                                settle=False, clock=True)
            check(wait_py(pg, lambda: len(d.held) == 1), 'metadata request held')
            pg.clock.run_for(18000)
            check(label(pg) == 'Prüfe Drive…', f'still waiting before the deadline ({label(pg)})')
            pg.clock.run_for(2100)
            check(wait_label(pg, 'Offline'), f'badge after the deadline ({label(pg)})')
            check('sync-warn' in pg.evaluate("document.getElementById('btn-sync-status').className"), 'warn badge')
            check(not toasts(pg), f'no toast ({toasts(pg)})')
            pg.click('#btn-sync-status')  # the lock is free: a manual sync runs at once
            check(wait_toast(pg, UP_TO_DATE), f'next sync ran ({toasts(pg)})')
            d.release()  # the late answer changes nothing
            quiet(pg)
            check(cards(pg) == 1 and baseline(pg) == (M0, U0), 'catalog and baseline unchanged')

        with scenario('102. manual sync, metadata never answers: "Offline" and a German toast; the next sync runs'):
            d = FakeDrive(remote=catalog(U0, 1, 'l'), modified=M0, hold={'meta': [1]})
            ctx, pg = open_page(b, d, {SETTINGS_KEY: {**BASELINE, 'autoSync': False}, TOKEN_KEY: valid_token(),
                                       CATALOG_KEY: LOCAL_SYNCED}, clock=True)
            pg.click('#btn-sync-status')
            check(wait_py(pg, lambda: len(d.held) == 1), 'metadata request held')
            pg.clock.run_for(20100)
            check(wait_toast(pg, 'Keine Verbindung zu Google Drive.'), f'German toast ({toasts(pg)})')
            check(label(pg) == 'Offline', f'badge ({label(pg)})')
            pg.click('#btn-sync-status')
            check(wait_toast(pg, UP_TO_DATE), f'next sync ran without a reload ({toasts(pg)})')

        with scenario('103. pull download never answers: "Offline" after 30 s; catalog and baseline unchanged'):
            d = FakeDrive(remote=REMOTE_OTHER, modified=M1, hold={'download': [1]})
            ctx, pg = open_page(b, d, {SETTINGS_KEY: BASELINE, TOKEN_KEY: valid_token(), CATALOG_KEY: LOCAL_SYNCED},
                                settle=False, clock=True)
            check(wait_py(pg, lambda: len(d.held) == 1), 'download held')
            pg.clock.run_for(20100)
            check(label(pg) == 'Prüfe Drive…', f'a download has 30 s ({label(pg)})')
            pg.clock.run_for(10000)
            check(wait_label(pg, 'Offline'), f'badge after the deadline ({label(pg)})')
            d.release()  # the response arrives after the deadline
            quiet(pg)
            check(cards(pg) == 1 and baseline(pg) == (M0, U0), f'nothing applied ({cards(pg)} cards, {baseline(pg)})')
            check(not toasts(pg), f'no toast ({toasts(pg)})')

        with scenario('104. a conflict choice waiting behind a hanging sync runs after its deadline'):
            d, pg = conflict_with_waiting_sync(b, clock=True)
            pg.click('#btn-conflict-local')  # queued behind the automatic sync's hanging download
            quiet(pg)
            check(not d.uploaded, 'choice waits for the sync')
            pg.clock.run_for(30100)
            check(wait_toast(pg, 'Katalog auf Google Drive gespeichert.'), f'choice ran after the deadline ({toasts(pg)})')
            check(len(d.uploaded) == 1, f'one upload ({len(d.uploaded)})')

        with scenario('105. "Trennen" during a hanging request: "Drive getrennt" at once, no error; reconnect works'):
            d = FakeDrive(remote=catalog(U0, 1, 'l'), modified=M0, hold={'meta': [1]})
            ctx, pg = open_page(b, d, {SETTINGS_KEY: BASELINE, TOKEN_KEY: valid_token(), CATALOG_KEY: LOCAL_SYNCED},
                                settle=False, clock=True)
            check(wait_py(pg, lambda: len(d.held) == 1), 'metadata request held')
            pg.click('#btn-open-settings')
            pg.click('#btn-gdrive-disconnect')
            check(label(pg) == 'Drive getrennt', f'badge at once ({label(pg)})')
            quiet(pg)
            check(label(pg) == 'Drive getrennt', f'no error badge from the aborted request ({label(pg)})')
            check(toasts(pg) == ['Google-Drive-Verbindung getrennt.'], f'no error toast ({toasts(pg)})')
            pg.click('#btn-gdrive-connect')  # reconnect: the lock is free without advancing the clock
            check(wait_label(pg, 'Synchronisiert'), f'synced after the reconnect ({label(pg)}, {toasts(pg)})')
            d.release()
            quiet(pg)
            check(cards(pg) == 1 and baseline(pg) == (M0, U0), 'late answer changed nothing')

        with scenario('106. account switch during a hanging request: the old request is aborted, the new sync runs'):
            d = FakeDrive(remote=catalog(U0, 1, 'l'), modified=M0, hold={'meta': [1]}, email='b@example.com')
            ctx, pg = open_page(b, d, {SETTINGS_KEY: {**BASELINE, 'pendingPushStamps': [U2]}, TOKEN_KEY: valid_token(),
                                       CATALOG_KEY: LOCAL_SYNCED},
                                settle=False, clock=True)
            check(wait_py(pg, lambda: len(d.held) == 1), 'metadata request of account A held')
            pg.click('#btn-open-settings')
            pg.click('#btn-gdrive-connect')  # "Neu anmelden": account B
            check(wait_label(pg, 'Synchronisiert'), f'account B synced without a deadline ({label(pg)}, {toasts(pg)})')
            check(ls(pg, SETTINGS_KEY).get('driveAccountHint') == 'b@example.com', 'linked to account B')
            check(not any('Verbindung' in t for t in toasts(pg)), f'no error toast ({toasts(pg)})')
            check([u for m, u in d.failed if 'fields=id,name,modifiedTime,trashed' in u],
                  f'the held metadata request of account A was aborted ({d.failed})')
            check(setting(pg, 'pendingPushStamps') == [], f'pending upload stamps of account A cleared ({setting(pg, "pendingPushStamps")})')

        with scenario('107. "Lokalen Katalog leeren" during a hanging download: the next pull does not wait'):
            d = FakeDrive(remote=REMOTE_OTHER, modified=M1, hold={'download': [1]})
            ctx, pg = open_page(b, d, {SETTINGS_KEY: BASELINE, TOKEN_KEY: valid_token(), CATALOG_KEY: LOCAL_SYNCED},
                                settle=False, clock=True)
            check(wait_py(pg, lambda: len(d.held) == 1), 'download held')
            pg.click('#btn-open-settings')
            pg.click('#btn-clear-local')
            check(cards(pg) == 0, 'cleared at once')
            pg.click('#btn-sync-status')  # no clock advance: the hanging read was aborted
            check(wait_cards(pg, 3), f'pulled at once ({cards(pg)} cards)')
            check(baseline(pg) == (M1, U1), f'baseline after the pull ({baseline(pg)})')
            check([u for m, u in d.failed if 'alt=media' in u], f'the held read was aborted ({d.failed})')

        with scenario('108. a cover upload that never answers ends the pass as "Offline"; the next sync sends the rest'):
            two_covers = {**LOCAL_EDITED, 'items': [{**item(0, 'l'), 'hasLocalCover': True}, {**item(1, 'l'), 'hasLocalCover': True}]}
            d = FakeDrive(remote=catalog(U0, 1, 'l'), modified=M0, hold={'cover': [1]})
            ctx, pg = open_page(b, d, {SETTINGS_KEY: {**BASELINE, 'autoSync': False}, TOKEN_KEY: valid_token(),
                                       CATALOG_KEY: two_covers}, clock=True)
            pg.evaluate("""async () => {
              const cache = await caches.open('plattenregal-covers-v1');
              for (const id of ['l0', 'l1']) {
                await cache.put(new URL(`./_local_covers/${id}.jpg`, location.href).href,
                  new Response(new Blob(['fake-jpeg'], { type: 'image/jpeg' }), { headers: { 'Content-Type': 'image/jpeg' } }));
              }
            }""")
            pg.click('#btn-sync-status')
            check(wait_py(pg, lambda: len(d.held) == 1), 'first cover upload held')
            pg.clock.run_for(30100)
            check(label(pg) == 'Synchronisiere…', f'a cover upload has 60 s ({label(pg)})')
            pg.clock.run_for(30000)
            check(wait_label(pg, 'Offline'), f'badge after the deadline ({label(pg)})')
            check(len(d.kinds('cover')) == 1 and not d.uploaded, f'pass ended: no second cover, no catalog ({d.log})')
            pg.click('#btn-sync-status')
            check(wait_toast(pg, 'Katalog auf Google Drive gespeichert.'), f'next sync pushed ({toasts(pg)})')
            check(len(d.kinds('cover')) == 3 and len(d.uploaded) == 1, f'both covers, then the catalog ({len(d.kinds("cover"))})')

        with scenario('109. upload reached Drive but its answer was lost: the next sync adopts, no conflict'):
            d = FakeDrive(remote=catalog(U0, 1, 'l'), modified=M0, lose_upload_reply=1)
            ctx, pg = open_page(b, d, {SETTINGS_KEY: BASELINE, TOKEN_KEY: valid_token(), CATALOG_KEY: LOCAL_EDITED},
                                settle=False, clock=True)
            check(wait_py(pg, lambda: len(d.uploaded) == 1), 'upload written on Drive')
            pg.clock.run_for(30100)
            check(wait_label(pg, 'Offline'), f'badge after the lost answer ({label(pg)})')
            check(baseline(pg) == (M0, U0), 'no baseline without an answer')
            pg.click('#btn-sync-status')
            check(wait_toast(pg, UP_TO_DATE), f'adopted ({toasts(pg)})')
            check(not conflict_open(pg), 'no conflict dialog')
            check(len(d.uploaded) == 1, f'no second upload ({len(d.uploaded)})')
            check(baseline(pg) == (d.modified, U2), f'baseline adopted ({baseline(pg)})')
            check(setting(pg, 'pendingPushStamps') == [], f'the stamp seen on Drive is settled ({setting(pg, "pendingPushStamps")})')

        with scenario('110. "Lokale Version hochladen" times out: "Offline" and a toast, no baseline, asked again'):
            d = FakeDrive(remote=REMOTE_OTHER, modified=M1, hold={'upload': [1]})
            ctx, pg = open_page(b, d, {SETTINGS_KEY: BASELINE, TOKEN_KEY: valid_token(), CATALOG_KEY: LOCAL_EDITED},
                                clock=True)
            check(conflict_open(pg) is True, 'conflict dialog')
            pg.click('#btn-conflict-local')
            check(wait_py(pg, lambda: len(d.held) == 1), 'upload held')
            pg.clock.run_for(30100)
            check(wait_toast(pg, 'Keine Verbindung zu Google Drive.'), f'German toast ({toasts(pg)})')
            check(label(pg) == 'Offline' and not conflict_open(pg), f'"Offline", dialog closed ({label(pg)})')
            check(baseline(pg) == (M0, U0) and not d.uploaded, f'no baseline, nothing written ({baseline(pg)})')
            pg.click('#btn-sync-status')
            check(wait_conflict(pg), 'the next sync finds the conflict again')

        with scenario('111. "Drive-Version übernehmen" times out: "Offline" and a toast, nothing applied, asked again'):
            # Metadata requests: 1 and 2 by the startup sync (before and after the download), 3 by the choice.
            d = FakeDrive(remote=REMOTE_OTHER, modified=M1, hold={'meta': [3]})
            ctx, pg = open_page(b, d, {SETTINGS_KEY: BASELINE, TOKEN_KEY: valid_token(), CATALOG_KEY: LOCAL_EDITED},
                                clock=True)
            check(conflict_open(pg) is True, 'conflict dialog')
            pg.click('#btn-conflict-remote')
            check(wait_py(pg, lambda: len(d.held) == 1), "the choice's metadata request held")
            pg.clock.run_for(20100)
            check(wait_toast(pg, 'Keine Verbindung zu Google Drive.'), f'German toast ({toasts(pg)})')
            check(label(pg) == 'Offline' and not conflict_open(pg), f'"Offline", dialog closed ({label(pg)})')
            check(cards(pg) == 2 and baseline(pg) == (M0, U0), f'nothing applied ({cards(pg)} cards, {baseline(pg)})')
            pg.click('#btn-sync-status')
            check(wait_conflict(pg), 'the next sync finds the conflict again')

        # --- issue #15: pending upload stamps. Drive holding one of this device's own unconfirmed
        # uploads is adopted as the baseline, never shown as a conflict or pulled over newer work. ---
        def lost_upload_answer(local=LOCAL_EDITED):
            """Startup push of the local catalog (U2) reaches Drive, its answer is lost: "Offline"
            after 30 s, no baseline, U2 remembered as a pending upload."""
            d = FakeDrive(remote=catalog(U0, 1, 'l'), modified=M0, lose_upload_reply=1)
            ctx, pg = open_page(b, d, {SETTINGS_KEY: BASELINE, TOKEN_KEY: valid_token(), CATALOG_KEY: local},
                                settle=False, clock=True)
            check(wait_py(pg, lambda: len(d.uploaded) == 1), 'upload written on Drive')
            pg.clock.run_for(30100)
            check(wait_label(pg, 'Offline'), f'badge after the lost answer ({label(pg)})')
            check(baseline(pg) == (M0, U0), 'no baseline without an answer')
            check(setting(pg, 'pendingPushStamps') == [U2], f'U2 pending ({setting(pg, "pendingPushStamps")})')
            return d, pg

        with scenario('112. lost upload answer, then a local edit: the next sync uploads the edit, no conflict'):
            d, pg = lost_upload_answer()
            stamp = edit_locally(pg)  # its automatic sync finds Drive holding this device's U2
            check(wait_py(pg, lambda: len(d.uploaded) == 2), f'the edit is uploaded ({len(d.uploaded)})')
            wait_idle(pg)
            check(not conflict_open(pg), 'no conflict dialog')
            check(d.remote.get('updatedAt') == stamp, f'Drive holds the newer catalog ({d.remote.get("updatedAt")})')
            check(baseline(pg) == (d.modified, stamp), f'baseline recorded ({baseline(pg)})')
            check(setting(pg, 'pendingPushStamps') == [], f'no pending stamps ({setting(pg, "pendingPushStamps")})')
            check(label(pg) == 'Synchronisiert', f'badge ({label(pg)})')
            check(not success_toasts(pg), f'automatic sync is silent ({toasts(pg)})')

        with scenario('113. a timed-out upload lands on Drive after a newer push: no pull, the newer catalog again'):
            d = FakeDrive(remote=catalog(U0, 1, 'l'), modified=M0, hold={'upload': [1]})
            ctx, pg = open_page(b, d, {SETTINGS_KEY: BASELINE, TOKEN_KEY: valid_token(), CATALOG_KEY: LOCAL_EDITED},
                                settle=False, clock=True)
            check(wait_py(pg, lambda: len(d.held) == 1), 'upload of U2 held')
            pg.clock.run_for(30100)
            check(wait_label(pg, 'Offline'), f'badge after the deadline ({label(pg)})')
            stamp = edit_locally(pg)
            check(wait_py(pg, lambda: len(d.uploaded) == 1), f'the edit is uploaded ({len(d.uploaded)})')
            wait_idle(pg)
            check(baseline(pg) == (d.modified, stamp), f'baseline after the second push ({baseline(pg)})')
            check(setting(pg, 'pendingPushStamps') == [U2],
                  f'the confirmed push drops only its own stamp ({setting(pg, "pendingPushStamps")})')
            d.release()  # Drive commits the timed-out upload of U2 late, over the newer catalog
            check(d.remote.get('updatedAt') == U2 and len(d.uploaded) == 2, 'Drive now holds the older U2')
            pg.click('#btn-sync-status')
            check(wait_toast(pg, 'Katalog auf Google Drive gespeichert.'), f'the newer catalog uploaded again ({toasts(pg)})')
            check(not conflict_open(pg), 'no conflict dialog')
            check(local_stamp(pg) == stamp and cards(pg) == 2, f'no pull of the older catalog ({local_stamp(pg)})')
            check(not any(t.startswith('Katalog von Google Drive aktualisiert') for t in toasts(pg)), f'no pull toast ({toasts(pg)})')
            check(len(d.uploaded) == 3 and d.remote.get('updatedAt') == stamp, f'Drive holds the newer catalog ({d.remote.get("updatedAt")})')
            check(baseline(pg) == (d.modified, stamp), f'baseline recorded ({baseline(pg)})')
            check(setting(pg, 'pendingPushStamps') == [], f'no pending stamps ({setting(pg, "pendingPushStamps")})')

        with scenario('113b. a retry of the unchanged snapshot is confirmed; the timed-out first attempt lands later: no pull'):
            d = FakeDrive(remote=catalog(U0, 1, 'l'), modified=M0, hold={'upload': [1]})
            ctx, pg = open_page(b, d, {SETTINGS_KEY: BASELINE, TOKEN_KEY: valid_token(), CATALOG_KEY: LOCAL_EDITED},
                                settle=False, clock=True)
            check(wait_py(pg, lambda: len(d.held) == 1), 'attempt 1 of U2 held')
            pg.clock.run_for(30100)
            check(wait_label(pg, 'Offline'), f'badge after the deadline ({label(pg)})')
            pg.click('#btn-sync-status')  # retries the unchanged U2
            check(wait_py(pg, lambda: len(d.uploaded) == 1), f'retry of U2 uploaded ({len(d.uploaded)})')
            wait_idle(pg)
            check(baseline(pg) == (d.modified, U2), f'retry confirmed ({baseline(pg)})')
            check(setting(pg, 'pendingPushStamps') == [U2],
                  f'the entry of attempt 1 stays listed ({setting(pg, "pendingPushStamps")})')
            stamp = edit_locally(pg)
            check(wait_py(pg, lambda: len(d.uploaded) == 2), f'the edit is uploaded ({len(d.uploaded)})')
            wait_idle(pg)
            check(baseline(pg) == (d.modified, stamp) and setting(pg, 'pendingPushStamps') == [U2],
                  f'edit confirmed, U2 still listed ({setting(pg, "pendingPushStamps")})')
            d.release()  # attempt 1 of U2 lands late, over the edit
            check(d.remote.get('updatedAt') == U2 and len(d.uploaded) == 3, 'Drive now holds the older U2')
            pg.click('#btn-sync-status')
            check(wait_py(pg, lambda: len(d.uploaded) == 4), f'the edit uploaded again ({len(d.uploaded)})')
            wait_idle(pg)
            check(not conflict_open(pg), 'no conflict dialog')
            check(local_stamp(pg) == stamp, f'no pull of the older U2 ({local_stamp(pg)})')
            check(d.remote.get('updatedAt') == stamp, f'Drive holds the edit ({d.remote.get("updatedAt")})')
            check(baseline(pg) == (d.modified, stamp), f'baseline recorded ({baseline(pg)})')
            check(setting(pg, 'pendingPushStamps') == [], f'no pending stamps ({setting(pg, "pendingPushStamps")})')

        with scenario('113c. the timed-out first attempt lands while this device still holds that snapshot: adopted, not pulled'):
            d = FakeDrive(remote=catalog(U0, 1, 'l'), modified=M0, hold={'upload': [1]})
            ctx, pg = open_page(b, d, {SETTINGS_KEY: {**BASELINE, 'autoSync': False}, TOKEN_KEY: valid_token(),
                                       CATALOG_KEY: LOCAL_EDITED}, clock=True)
            pg.click('#btn-sync-status')
            check(wait_py(pg, lambda: len(d.held) == 1), 'attempt 1 of U2 held')
            pg.clock.run_for(30100)
            check(wait_label(pg, 'Offline'), f'badge after the deadline ({label(pg)})')
            pg.click('#btn-sync-status')  # retries the unchanged U2
            check(wait_py(pg, lambda: len(d.uploaded) == 1), f'retry of U2 uploaded ({len(d.uploaded)})')
            wait_idle(pg)
            check(setting(pg, 'pendingPushStamps') == [U2], f'attempt 1 still listed ({setting(pg, "pendingPushStamps")})')
            d.release()  # attempt 1 lands late: same snapshot, newer modifiedTime
            check(len(d.uploaded) == 2, 'attempt 1 written on Drive')
            # Records every toast of the next sync, also one that expires before it is read.
            pg.evaluate("""() => {
              window.__toastLog = [];
              new MutationObserver((records) => {
                for (const r of records) for (const n of r.addedNodes) {
                  if (n.classList?.contains('toast')) window.__toastLog.push(n.textContent);
                }
              }).observe(document.body, { subtree: true, childList: true });
            }""")
            pg.click('#btn-sync-status')
            check(wait_toast(pg, UP_TO_DATE), f'adopted ({toasts(pg)})')
            log = pg.evaluate('window.__toastLog')
            check(log == [UP_TO_DATE], f'no pull toast during the sync ({log})')
            check(len(d.uploaded) == 2 and local_stamp(pg) == U2, 'no upload, catalog unchanged')
            check(baseline(pg) == (d.modified, U2), f'baseline adopted ({baseline(pg)})')
            check(setting(pg, 'pendingPushStamps') == [], f'its entry removed ({setting(pg, "pendingPushStamps")})')

        with scenario('113d. re-reading the confirmed retry does not settle the timed-out attempt; it lands later: no pull'):
            d = FakeDrive(remote=catalog(U0, 1, 'l'), modified=M0, hold={'upload': [1]})
            ctx, pg = open_page(b, d, {SETTINGS_KEY: BASELINE, TOKEN_KEY: valid_token(), CATALOG_KEY: catalog(U2, 1, 'l')},
                                settle=False, clock=True)
            check(wait_py(pg, lambda: len(d.held) == 1), 'attempt A of U2 held')
            pg.clock.run_for(30100)
            check(wait_label(pg, 'Offline'), f'badge after the deadline ({label(pg)})')
            pg.click('#btn-sync-status')  # retry B of the unchanged U2
            check(wait_py(pg, lambda: len(d.uploaded) == 1), f'retry B uploaded ({len(d.uploaded)})')
            wait_idle(pg)
            m_b = d.modified
            check(baseline(pg) == (m_b, U2), f'retry B confirmed ({baseline(pg)})')
            check(setting(pg, 'pendingPushStamps') == [U2], f'attempt A still listed ({setting(pg, "pendingPushStamps")})')
            pg.click('.media-card')
            wait_js(pg, "document.getElementById('media-modal').open")
            pg.click('#btn-delete-media')  # confirm() is accepted; its sync downloads B's unchanged U2
            wait_cards(pg, 0)
            check(wait_conflict(pg), 'conflict dialog')
            wait_idle(pg)
            check(len(d.kinds('download')) >= 1, f'Drive catalog downloaded ({len(d.kinds("download"))})')
            check(conflict_text(pg) == 'Der Katalog auf diesem Gerät ist leer, auf Google Drive liegt 1 Medium.',
                  f'reason: emptied ({conflict_text(pg)})')
            check(baseline(pg) == (m_b, U2), f'baseline unchanged ({baseline(pg)})')
            check(setting(pg, 'pendingPushStamps') == [U2],
                  f'the already accounted version does not settle attempt A ({setting(pg, "pendingPushStamps")})')
            pg.click('#btn-conflict-remote')  # "Drive-Version übernehmen"
            check(wait_cards(pg, 1), f'Drive version applied ({cards(pg)} cards)')
            wait_idle(pg)
            check(local_stamp(pg) == U2 and baseline(pg) == (m_b, U2), f'pulled U2 ({baseline(pg)})')
            stamp = edit_locally(pg)
            check(wait_py(pg, lambda: len(d.uploaded) == 2), f'the edit is uploaded ({len(d.uploaded)})')
            wait_idle(pg)
            check(baseline(pg) == (d.modified, stamp) and setting(pg, 'pendingPushStamps') == [U2],
                  f'edit confirmed, attempt A still listed ({setting(pg, "pendingPushStamps")})')
            d.release()  # attempt A lands late, over the edit
            check(d.remote.get('updatedAt') == U2 and len(d.uploaded) == 3, 'Drive now holds the older U2')
            pg.evaluate("""() => {
              window.__toastLog = [];
              new MutationObserver((records) => {
                for (const r of records) for (const n of r.addedNodes) {
                  if (n.classList?.contains('toast')) window.__toastLog.push(n.textContent);
                }
              }).observe(document.body, { subtree: true, childList: true });
            }""")
            pg.click('#btn-sync-status')
            check(wait_py(pg, lambda: len(d.uploaded) == 4), f'the edit uploaded again ({len(d.uploaded)})')
            wait_idle(pg)
            log = pg.evaluate('window.__toastLog')
            check(not any(t.startswith('Katalog von Google Drive aktualisiert') for t in log), f'no pull toast ({log})')
            check(not conflict_open(pg), 'no conflict dialog')
            check(local_stamp(pg) == stamp and cards(pg) == 1, f'no pull of the older U2 ({local_stamp(pg)})')
            check(d.remote.get('updatedAt') == stamp, f'Drive holds the edit ({d.remote.get("updatedAt")})')
            check(baseline(pg) == (d.modified, stamp), f'baseline recorded ({baseline(pg)})')
            check(setting(pg, 'pendingPushStamps') == [], f'no pending stamps ({setting(pg, "pendingPushStamps")})')

        # Armed by window.__failConfirmWrite: 'shrink' fails the first settings write that stores a
        # shorter pending list, 'baseline' the first that stores another lastRemoteModifiedTime
        # (storage full). Either way the confirmation of retry B fails to store.
        fail_confirm_write = f"""(() => {{
          const realSet = Storage.prototype.setItem;
          const realGet = Storage.prototype.getItem;
          window.__failConfirmWrite = null;
          window.__confirmWriteFailed = false;
          Storage.prototype.setItem = function (key, value) {{
            const mode = window.__failConfirmWrite;
            if (key === {json.dumps(SETTINGS_KEY)} && mode) {{
              const before = JSON.parse(realGet.call(this, key) || '{{}}');
              const next = JSON.parse(value);
              const shrinks = (next.pendingPushStamps || []).length < (before.pendingPushStamps || []).length;
              const moves = next.lastRemoteModifiedTime !== before.lastRemoteModifiedTime;
              if ((mode === 'shrink' && shrinks) || (mode === 'baseline' && moves)) {{
                window.__failConfirmWrite = null;
                window.__confirmWriteFailed = true;
                throw new Error('QuotaExceededError');
              }}
            }}
            return realSet.call(this, key, value);
          }};
        }})();"""

        def retry_confirmed_unstored(mode):
            """Attempt A of U2 times out, retry B of the unchanged U2 is confirmed, but storing the
            confirmation fails (mode as in fail_confirm_write)."""
            d = FakeDrive(remote=catalog(U0, 1, 'l'), modified=M0, hold={'upload': [1]})
            ctx, pg = open_page(b, d, {SETTINGS_KEY: BASELINE, TOKEN_KEY: valid_token(), CATALOG_KEY: catalog(U2, 1, 'l')},
                                settle=False, clock=True, init=fail_confirm_write)
            check(wait_py(pg, lambda: len(d.held) == 1), 'attempt A of U2 held')
            pg.clock.run_for(30100)
            check(wait_label(pg, 'Offline'), f'badge after the deadline ({label(pg)})')
            pg.evaluate(f'window.__failConfirmWrite = {json.dumps(mode)}')
            pg.click('#btn-sync-status')  # retry B of the unchanged U2
            check(wait_py(pg, lambda: len(d.uploaded) == 1), f'retry B uploaded ({len(d.uploaded)})')
            wait_idle(pg)
            check(pg.evaluate('window.__confirmWriteFailed') is True, 'storing the confirmation failed')
            check(baseline(pg) == (M0, U0) and setting(pg, 'pendingPushStamps') == [U2, U2],
                  f'storage keeps the old baseline and both entries ({baseline(pg)}, {setting(pg, "pendingPushStamps")})')
            return d, pg

        def late_attempt_after_edit(d, pg):
            """An edit is pushed and confirmed, then attempt A lands late: the edit is uploaded again."""
            stamp = edit_locally(pg)
            check(wait_py(pg, lambda: len(d.uploaded) == 2), f'the edit is uploaded ({len(d.uploaded)})')
            wait_idle(pg)
            check(baseline(pg) == (d.modified, stamp) and setting(pg, 'pendingPushStamps') == [U2],
                  f'edit confirmed, attempt A still listed ({setting(pg, "pendingPushStamps")})')
            d.release()  # attempt A lands late, over the edit
            check(d.remote.get('updatedAt') == U2 and len(d.uploaded) == 3, 'Drive now holds the older U2')
            pg.evaluate("""() => {
              window.__toastLog = [];
              new MutationObserver((records) => {
                for (const r of records) for (const n of r.addedNodes) {
                  if (n.classList?.contains('toast')) window.__toastLog.push(n.textContent);
                }
              }).observe(document.body, { subtree: true, childList: true });
            }""")
            pg.click('#btn-sync-status')
            check(wait_py(pg, lambda: len(d.uploaded) == 4), f'the edit uploaded again ({len(d.uploaded)})')
            wait_idle(pg)
            log = pg.evaluate('window.__toastLog')
            check(not any(t.startswith('Katalog von Google Drive aktualisiert') for t in log), f'no pull toast ({log})')
            check(not conflict_open(pg), 'no conflict dialog')
            check(local_stamp(pg) == stamp, f'no pull of the older U2 ({local_stamp(pg)})')
            check(d.remote.get('updatedAt') == stamp, f'Drive holds the edit ({d.remote.get("updatedAt")})')
            check(baseline(pg) == (d.modified, stamp), f'baseline recorded ({baseline(pg)})')
            check(setting(pg, 'pendingPushStamps') == [], f'no pending stamps ({setting(pg, "pendingPushStamps")})')

        with scenario('113e. the confirmed retry cannot be stored; after an edit the timed-out attempt lands: no pull'):
            d, pg = retry_confirmed_unstored('shrink')
            late_attempt_after_edit(d, pg)

        with scenario('113f. the confirmed retry\'s baseline cannot be stored, then a reload; the timed-out attempt lands: no pull'):
            d, pg = retry_confirmed_unstored('baseline')
            reload(pg)  # the old baseline and both entries come back; B's version settles one of them
            check(baseline(pg) == (d.modified, U2), f'B adopted after the reload ({baseline(pg)})')
            check(setting(pg, 'pendingPushStamps') == [U2], f'attempt A still listed ({setting(pg, "pendingPushStamps")})')
            late_attempt_after_edit(d, pg)

        with scenario('114. pending stamps stay in the settings and are cleared by "Trennen" and "Leeren"'):
            d, pg = lost_upload_answer()
            check('pendingPushStamps' not in json.dumps(d.remote), 'not in catalog.json')
            check('pendingPushStamps' not in json.dumps(ls(pg, CATALOG_KEY)), 'not in the stored catalog')
            pg.click('#btn-open-settings')
            exported = download_text(pg, '#btn-export-json')
            check('pendingPushStamps' not in exported, 'not in the JSON export')
            pg.evaluate("""() => Object.defineProperty(navigator, 'clipboard', { configurable: true, value: {
              writeText(text) { window.__clip = text; return Promise.resolve(); } } })""")
            pg.click('#btn-copy-config-code')
            wait_js(pg, "typeof window.__clip === 'string'")
            cfg = base64.b64decode(pg.evaluate('window.__clip').split(':', 1)[1]).decode('utf-8')
            check('pendingPushStamps' not in cfg and U2 not in cfg, 'not in the Konfig-Code')
            pg.click('#btn-gdrive-disconnect')
            check(setting(pg, 'pendingPushStamps') == [], f'cleared by "Trennen" ({setting(pg, "pendingPushStamps")})')
            print('114b. "Lokalen Katalog leeren" clears them too')
            d, pg = lost_upload_answer()
            pg.click('#btn-open-settings')
            pg.click('#btn-clear-local')  # confirm() is accepted
            check(setting(pg, 'pendingPushStamps') == [], f'cleared by "Leeren" ({setting(pg, "pendingPushStamps")})')

        with scenario('115. the stamp cannot be stored: the upload still happens'):
            # The first settings write that records a pending stamp fails (storage full).
            fail_stamp_write = f"""(() => {{
              const realSet = Storage.prototype.setItem;
              window.__stampWriteFailed = false;
              Storage.prototype.setItem = function (key, value) {{
                if (key === {json.dumps(SETTINGS_KEY)} && !window.__stampWriteFailed && /"pendingPushStamps":\\["/.test(value)) {{
                  window.__stampWriteFailed = true;
                  throw new Error('QuotaExceededError');
                }}
                return realSet.call(this, key, value);
              }};
            }})();"""
            d = FakeDrive(remote=catalog(U0, 1, 'l'), modified=M0)
            ctx, pg = open_page(b, d, {SETTINGS_KEY: BASELINE, TOKEN_KEY: valid_token(), CATALOG_KEY: LOCAL_EDITED},
                                init=fail_stamp_write)
            check(pg.evaluate('window.__stampWriteFailed') is True, 'the stamp write failed')
            check(len(d.uploaded) == 1 and d.remote.get('updatedAt') == U2, f'uploaded anyway ({len(d.uploaded)})')
            check(baseline(pg) == (d.modified, U2), f'baseline recorded ({baseline(pg)})')
            check(label(pg) == 'Synchronisiert', f'badge ({label(pg)})')
            check(setting(pg, 'pendingPushStamps') == [], f'no pending stamps stored ({setting(pg, "pendingPushStamps")})')

        with scenario('116. T1 times out, T2\'s answer is lost and T2 is adopted: T1 stays listed, a late T1 is never pulled'):
            d = FakeDrive(remote=catalog(U0, 1, 'l'), modified=M0, hold={'upload': [1]})
            ctx, pg = open_page(b, d, {SETTINGS_KEY: BASELINE, TOKEN_KEY: valid_token(), CATALOG_KEY: LOCAL_EDITED},
                                settle=False, clock=True)
            check(wait_py(pg, lambda: len(d.held) == 1), 'upload of T1 (U2) held')
            pg.clock.run_for(30100)
            check(wait_label(pg, 'Offline'), f'T1 timed out ({label(pg)})')
            d.lose_upload_reply = 1
            t2 = edit_locally(pg)  # its automatic push reaches Drive, the answer is lost
            check(wait_py(pg, lambda: len(d.uploaded) == 1), 'T2 written on Drive')
            pg.clock.run_for(30100)
            check(wait_label(pg, 'Offline'), f'T2 answer lost ({label(pg)})')
            check(setting(pg, 'pendingPushStamps') == [U2, t2], f'T1 and T2 pending ({setting(pg, "pendingPushStamps")})')
            t3 = edit_locally(pg)  # its automatic sync finds T2 on Drive: adopt, then push T3
            check(wait_py(pg, lambda: len(d.uploaded) == 2), f'T3 uploaded ({len(d.uploaded)})')
            wait_idle(pg)
            check(not conflict_open(pg) and d.remote.get('updatedAt') == t3, 'no dialog, Drive holds T3')
            check(setting(pg, 'pendingPushStamps') == [U2], f'T1 still listed after the adopt of T2 ({setting(pg, "pendingPushStamps")})')
            d.release()  # T1 lands late, over T3
            check(d.remote.get('updatedAt') == U2 and len(d.uploaded) == 3, 'Drive now holds the older T1')
            pg.click('#btn-sync-status')
            check(wait_toast(pg, 'Katalog auf Google Drive gespeichert.'), f'T3 uploaded again ({toasts(pg)})')
            check(not conflict_open(pg), 'no conflict dialog')
            check(local_stamp(pg) == t3, f'no pull of T1 ({local_stamp(pg)})')
            check(len(d.uploaded) == 4 and d.remote.get('updatedAt') == t3, f'Drive holds T3 ({d.remote.get("updatedAt")})')
            check(baseline(pg) == (d.modified, t3), f'baseline recorded ({baseline(pg)})')
            check(setting(pg, 'pendingPushStamps') == [], f'no pending stamps ({setting(pg, "pendingPushStamps")})')

        with scenario('117. the adopt pass is not an attempt: after two retried passes the edit is still pushed'):
            d, pg = lost_upload_answer()
            d.hold['download'] = {1, 2}
            stamp = edit_locally(pg)
            for n in (1, 2):
                check(wait_py(pg, lambda: len(d.held) == 1), f'download {n} held')
                d.modified = f'2026-12-10T11:00:0{n}.000Z'  # Drive touched, same content: the pass retries
                d.release()
            check(wait_py(pg, lambda: len(d.uploaded) == 2), f'the third pass adopts, a fourth pushes ({len(d.uploaded)})')
            wait_idle(pg)
            check(len(d.kinds('download')) == 3, f'three downloads ({len(d.kinds("download"))})')
            check(not conflict_open(pg) and d.remote.get('updatedAt') == stamp, 'no dialog, Drive holds the edit')
            check(baseline(pg) == (d.modified, stamp), f'baseline recorded ({baseline(pg)})')
            check(setting(pg, 'pendingPushStamps') == [], f'no pending stamps ({setting(pg, "pendingPushStamps")})')

        with scenario('118. no baseline: the first upload\'s answer is lost, then an edit: pushed without a dialog'):
            d = FakeDrive(remote=None, lose_upload_reply=1)
            ctx, pg = open_page(b, d, {SETTINGS_KEY: BASE_SETTINGS, TOKEN_KEY: valid_token(), CATALOG_KEY: LOCAL_EDITED},
                                settle=False, clock=True)
            check(wait_py(pg, lambda: len(d.uploaded) == 1), 'catalog.json created on Drive')
            pg.clock.run_for(30100)
            check(wait_label(pg, 'Offline'), f'badge after the lost answer ({label(pg)})')
            check(baseline(pg) == (None, None), f'no baseline ({baseline(pg)})')
            check(setting(pg, 'pendingPushStamps') == [U2], f'U2 pending ({setting(pg, "pendingPushStamps")})')
            stamp = edit_locally(pg)
            check(wait_py(pg, lambda: len(d.uploaded) == 2), f'the edit is uploaded ({len(d.uploaded)})')
            wait_idle(pg)
            check(not conflict_open(pg), 'no conflict dialog')
            check([m for m, _ in d.kinds('upload')] == ['POST', 'PATCH'], f'created, then updated ({d.kinds("upload")})')
            check(d.remote.get('updatedAt') == stamp, f'Drive holds the edit ({d.remote.get("updatedAt")})')
            check(baseline(pg) == (d.modified, stamp), f'baseline recorded ({baseline(pg)})')
            check(setting(pg, 'pendingPushStamps') == [], f'no pending stamps ({setting(pg, "pendingPushStamps")})')

        with scenario('119. local catalog emptied after a lost upload answer: adopted, then asked (local emptied)'):
            d, pg = lost_upload_answer(local=catalog(U2, 1, 'l'))
            pg.click('.media-card')
            wait_js(pg, "document.getElementById('media-modal').open")
            pg.click('#btn-delete-media')  # confirm() is accepted
            wait_cards(pg, 0)
            check(wait_conflict(pg), 'conflict dialog')
            wait_idle(pg)
            check(conflict_text(pg) == 'Der Katalog auf diesem Gerät ist leer, auf Google Drive liegt 1 Medium.',
                  f'reason: emptied ({conflict_text(pg)})')
            check(primary_conflict_button(pg) == 'btn-conflict-remote', 'Drive version preferred')
            check(len(d.uploaded) == 1 and len(d.remote.get('items', [])) == 1, 'no upload of the empty catalog')
            check(baseline(pg) == (d.modified, U2), f'the own upload was adopted ({baseline(pg)})')
            check(setting(pg, 'pendingPushStamps') == [], f'no pending stamps ({setting(pg, "pendingPushStamps")})')

        with scenario('130. demo loaded, then the first connect finds another catalog: neither choice highlighted'):
            d = FakeDrive(remote=REMOTE_OTHER, modified=M1)
            ctx, pg = open_page(b, d, {SETTINGS_KEY: {'googleClientId': 'test-client.example', 'autoSync': False}})
            pg.click('#empty-demo-btn')
            check(wait_cards(pg, 6), f'demo loaded ({cards(pg)} cards)')
            check(not d.log, 'nothing sent before the connect')
            pg.click('#btn-open-settings')
            pg.click('#btn-gdrive-connect')
            check(wait_conflict(pg), 'conflict dialog')
            check(conflict_text(pg) == REASON_NO_BASELINE, f'reason: first connect ({conflict_text(pg)})')
            cls = conflict_button_classes(pg)
            check(all('btn-primary' not in c and 'btn-secondary' in c for c in cls.values()),
                  f'neither button highlighted ({cls})')
            focused = pg.evaluate('document.activeElement && document.activeElement.id')
            check(focused == 'conflict-title', f'focus on the heading, not on a choice ({focused})')
            check(not d.uploaded, 'nothing uploaded before a choice')
            pg.click('#btn-conflict-remote')
            check(wait_cards(pg, 3), f'Drive version applied ({cards(pg)} cards)')
            pg.keyboard.press('Escape')  # close Settings
            wait_js(pg, "!document.querySelector('dialog[open]')")
            print('130b. a later conflict of another reason highlights as before')
            edit_locally(pg)
            d.push_from_other_device(catalog(U3, 4, 'r'), M2)
            pg.click('#btn-sync-status')
            check(wait_conflict(pg), 'conflict dialog')
            check(REASON_REMOTE in conflict_text(pg), f'reason: remote changed ({conflict_text(pg)})')
            check(primary_conflict_button(pg) == 'btn-conflict-local', 'upload is the primary button again')
            check('btn-secondary' in conflict_button_classes(pg)['btn-conflict-remote'], 'Drive version secondary')
            focused = pg.evaluate('document.activeElement && document.activeElement.id')
            check(focused != 'conflict-title', f'default focus for other reasons ({focused})')

        with scenario('120. photo replaced on another device: one cover download, new photo shown and cached'):
            local = cover_catalog(U0, [own_photo(0, 'l', 'cov-l0', CV1), item(1, 'l')])
            remote = cover_catalog(U1, [own_photo(0, 'l', 'cov-l0', CV2), {**item(1, 'l'), 'notes': 'other'}])
            d = FakeDrive(remote=remote, modified=M1, covers={'cov-l0': photo('new-jpeg')})
            ctx, pg = open_page(b, d, {SETTINGS_KEY: MANUAL, TOKEN_KEY: valid_token(), CATALOG_KEY: local},
                                covers={'l0': ('old-jpeg', CV1)})
            check(wait_shown(pg, 'l0', 'old-jpeg'), f'startup shows the cached photo ({shown_cover(pg, "l0")})')
            check(not d.kinds('cover-download'), f'no cover download at startup ({d.log})')
            pg.click('#btn-sync-status')
            check(wait_toast(pg, pull_toast(2)), f'pulled ({toasts(pg)})')
            check(wait_shown(pg, 'l0', 'new-jpeg'), f'the new photo is shown ({shown_cover(pg, "l0")})')
            check(len(d.kinds('cover-download')) == 1, f'exactly one cover download ({d.kinds("cover-download")})')
            check(cached_cover(pg, 'l0') == {'text': 'new-jpeg', 'version': CV2}, f'cache holds the new version ({cached_cover(pg, "l0")})')
            check(not d.uploaded, 'nothing uploaded')
            reload(pg)
            check(wait_shown(pg, 'l0', 'new-jpeg'), 'still shown after a reload')
            check(len(d.kinds('cover-download')) == 1, f'no download after the reload ({len(d.kinds("cover-download"))})')
            print('120b. replacing the photo here stamps a new version that the upload carries')
            pg.click('.media-card[data-item-id="l0"]')
            wait_js(pg, "document.getElementById('media-modal').open")
            pg.set_input_files('#media-photo-input', files=[{'name': 'cover.png', 'mimeType': 'image/png', 'buffer': tiny_png()}])
            check(wait_js(pg, "document.getElementById('media-ai-status').textContent.startsWith('Foto bereit')"), 'photo ready')
            pg.click('#btn-save-media')
            wait_js(pg, "!document.getElementById('media-modal').open")
            mine = (local_item(pg, 'l0') or {}).get('coverUpdatedAt')
            check(mine not in (None, CV1, CV2), f'new cover version ({mine})')
            cached = cached_cover(pg, 'l0') or {}
            check(cached.get('version') == mine and cached.get('text') != 'new-jpeg', f'cache holds the new photo ({cached.get("version")})')
            check(wait_py(pg, lambda: shown_cover(pg, 'l0') not in (None, 'new-jpeg', 'revoked blob URL')), 'own new photo shown')
            check(len(d.kinds('cover')) == 1, f'photo uploaded ({d.kinds("cover")})')
            pg.click('#btn-sync-status')
            check(wait_py(pg, lambda: len(d.uploaded) == 1), 'catalog uploaded')
            up = next(i for i in d.uploaded[0]['items'] if i['id'] == 'l0')
            check(up.get('coverUpdatedAt') == mine and up.get('hasLocalCover') is True, f'upload carries the version ({up})')

        with scenario('121. photo removed on another device: no own photo shown, cache entry gone'):
            local = cover_catalog(U0, [own_photo(0, 'l', 'cov-l0', CV1), item(1, 'l')])
            remote = cover_catalog(U1, [{**item(0, 'l'), 'coverUpdatedAt': CV2}, item(1, 'l')])
            d = FakeDrive(remote=remote, modified=M1)
            ctx, pg = open_page(b, d, {SETTINGS_KEY: MANUAL, TOKEN_KEY: valid_token(), CATALOG_KEY: local},
                                covers={'l0': ('old-jpeg', CV1)})
            check(wait_shown(pg, 'l0', 'old-jpeg'), 'startup shows the cached photo')
            pg.click('#btn-sync-status')
            check(wait_toast(pg, pull_toast(2)), f'pulled ({toasts(pg)})')
            check(wait_shown(pg, 'l0', None), f'no own photo shown ({shown_cover(pg, "l0")})')
            check(wait_py(pg, lambda: cached_cover(pg, 'l0') is None), 'cache entry pruned')
            check(not d.kinds('cover-download'), f'no cover download ({d.kinds("cover-download")})')
            reload(pg)
            check(shown_cover(pg, 'l0') is None and not d.kinds('cover-download'), 'still none after a reload')
            print('121b. replaced by an official cover on another device')
            official = 'https://covers.example/l0.jpg'
            remote = cover_catalog(U1, [{**item(0, 'l'), 'coverUrl': official, 'coverUpdatedAt': CV2}, item(1, 'l')])
            d = FakeDrive(remote=remote, modified=M1)
            ctx, pg = open_page(b, d, {SETTINGS_KEY: MANUAL, TOKEN_KEY: valid_token(), CATALOG_KEY: local},
                                covers={'l0': ('old-jpeg', CV1)})
            pg.click('#btn-sync-status')
            check(wait_toast(pg, pull_toast(2)), f'pulled ({toasts(pg)})')
            check(wait_shown(pg, 'l0', official), f'official cover shown ({shown_cover(pg, "l0")})')
            check(wait_py(pg, lambda: cached_cover(pg, 'l0') is None), 'cache entry pruned')
            check(not d.kinds('cover-download'), 'no cover download')
            print('121c. removing the photo here stamps a new version and deletes the copies')
            d = FakeDrive(remote=cover_catalog(U0, local['items']), modified=M0, covers={'cov-l0': photo('old-jpeg')})
            ctx, pg = open_page(b, d, {SETTINGS_KEY: MANUAL, TOKEN_KEY: valid_token(), CATALOG_KEY: local},
                                covers={'l0': ('old-jpeg', CV1)})
            pg.click('.media-card[data-item-id="l0"]')
            wait_js(pg, "document.getElementById('media-modal').open")
            pg.click('#btn-remove-cover')
            pg.click('#btn-save-media')
            wait_js(pg, "!document.getElementById('media-modal').open")
            mine = (local_item(pg, 'l0') or {}).get('coverUpdatedAt')
            check(mine not in (None, CV1), f'new cover version ({mine})')
            check(cached_cover(pg, 'l0') is None and shown_cover(pg, 'l0') is None, 'cache entry and photo gone')
            check(wait_py(pg, lambda: 'cov-l0' not in d.covers), f'Drive photo deleted ({d.kinds("cover-delete")})')
            pg.click('#btn-sync-status')
            check(wait_py(pg, lambda: len(d.uploaded) == 1), 'catalog uploaded')
            up = next(i for i in d.uploaded[0]['items'] if i['id'] == 'l0')
            check((up.get('coverUpdatedAt'), up.get('hasLocalCover'), up.get('coverDriveFileId')) == (mine, False, None),
                  f'upload carries the removal ({up})')

        with scenario('122. pull with unchanged cover versions: no cover download'):
            local = cover_catalog(U0, [own_photo(0, 'l', 'cov-l0', CV1), own_photo(1, 'l', 'cov-l1', None), item(2, 'l')])
            remote = cover_catalog(U1, [own_photo(0, 'l', 'cov-l0', CV1), own_photo(1, 'l', 'cov-l1', None),
                                        {**item(2, 'l'), 'notes': 'other'}])
            d = FakeDrive(remote=remote, modified=M1, covers={'cov-l0': photo('drive-l0'), 'cov-l1': photo('drive-l1')})
            ctx, pg = open_page(b, d, {SETTINGS_KEY: MANUAL, TOKEN_KEY: valid_token(), CATALOG_KEY: local},
                                covers={'l0': ('old-l0', CV1), 'l1': ('old-l1', None)})
            pg.click('#btn-sync-status')
            check(wait_toast(pg, pull_toast(3)), f'pulled ({toasts(pg)})')
            check(wait_shown(pg, 'l0', 'old-l0') and wait_shown(pg, 'l1', 'old-l1'), 'cached photos shown')
            quiet(pg)
            check(not d.kinds('cover-download'), f'no cover download ({d.kinds("cover-download")})')
            check(cached_cover(pg, 'l0') == {'text': 'old-l0', 'version': CV1}, f'cache kept ({cached_cover(pg, "l0")})')
            check(cached_cover(pg, 'l1') == {'text': 'old-l1', 'version': None}, f'legacy entry kept ({cached_cover(pg, "l1")})')

        with scenario('123. v3 catalog and legacy cache entry: cached photo shown, no download, no upload'):
            v3 = cover_catalog(U0, [own_photo(0, 'l', 'cov-l0', STRIPPED)], schema=3)
            d = FakeDrive(remote=cover_catalog(U0, [own_photo(0, 'l', 'cov-l0', STRIPPED)], schema=3), modified=M0,
                          covers={'cov-l0': photo('drive-jpeg')})
            ctx, pg = open_page(b, d, {SETTINGS_KEY: BASELINE, TOKEN_KEY: valid_token(), CATALOG_KEY: v3},
                                covers={'l0': ('legacy-jpeg', None)})
            check(wait_shown(pg, 'l0', 'legacy-jpeg'), f'legacy photo shown ({shown_cover(pg, "l0")})')
            check(label(pg) == 'Synchronisiert', f'startup sync is a no-op ({label(pg)})')
            check(not d.kinds('cover-download') and not d.kinds('download') and not d.uploaded,
                  f'no cover download, no catalog download, no upload ({d.log})')
            stored = ls(pg, CATALOG_KEY)
            check((stored.get('updatedAt'), stored.get('revision')) == (U0, 4), 'updatedAt and revision unchanged')
            check(cached_cover(pg, 'l0') == {'text': 'legacy-jpeg', 'version': None}, 'legacy entry kept')
            reload(pg)
            check(wait_shown(pg, 'l0', 'legacy-jpeg') and not d.kinds('cover-download'), 'same after a reload')
            print('123b. a v3 catalog pulled from an old client keeps the legacy entry')
            d.push_from_other_device(cover_catalog(U1, [own_photo(0, 'l', 'cov-l0', STRIPPED), item(1, 'r')], schema=3), M1)
            pg.click('#btn-sync-status')
            check(wait_toast(pg, pull_toast(2)), f'pulled ({toasts(pg)})')
            check(wait_shown(pg, 'l0', 'legacy-jpeg'), 'legacy photo still shown')
            quiet(pg)
            check(not d.kinds('cover-download') and not d.uploaded, f'no cover download, no upload ({d.log})')
            check((ls(pg, CATALOG_KEY) or {}).get('schemaVersion') == 4, 'stored as v4 after the pull')

        with scenario('124. cover version dropped by an old client: one re-download, then none'):
            local = cover_catalog(U0, [own_photo(0, 'l', 'cov-l0', CV1)])
            remote = cover_catalog(U1, [own_photo(0, 'l', 'cov-l0', STRIPPED), item(1, 'r')], schema=3)
            d = FakeDrive(remote=remote, modified=M1, covers={'cov-l0': photo('same-jpeg')})
            ctx, pg = open_page(b, d, {SETTINGS_KEY: MANUAL, TOKEN_KEY: valid_token(), CATALOG_KEY: local},
                                covers={'l0': ('same-jpeg-cached', CV1)})
            pg.click('#btn-sync-status')
            check(wait_toast(pg, pull_toast(2)), f'pulled ({toasts(pg)})')
            check(wait_shown(pg, 'l0', 'same-jpeg'), f'photo shown from Drive ({shown_cover(pg, "l0")})')
            check(len(d.kinds('cover-download')) == 1, f'one re-download ({d.kinds("cover-download")})')
            check(cached_cover(pg, 'l0') == {'text': 'same-jpeg', 'version': None}, f'cached without a version ({cached_cover(pg, "l0")})')
            d.push_from_other_device(cover_catalog(U3, [own_photo(0, 'l', 'cov-l0', STRIPPED, notes='x'), item(1, 'r')], schema=3), M2)
            pg.click('#btn-sync-status')
            check(wait_py(pg, lambda: local_stamp(pg) == U3), 'second pull applied')
            check(wait_shown(pg, 'l0', 'same-jpeg'), 'photo still shown')
            quiet(pg)
            reload(pg)
            check(wait_shown(pg, 'l0', 'same-jpeg'), 'shown after a reload')
            check(len(d.kinds('cover-download')) == 1, f'no further download ({len(d.kinds("cover-download"))})')

        with scenario('125. a pending local photo (not on Drive yet) survives a held-back pull and its prune'):
            # l0's photo was saved here, but its upload was skipped (the catalog push went through):
            # hasLocalCover without a Drive ID, the cache holds the only copy.
            local = cover_catalog(U0, [own_photo(0, 'l', None, CV1), item(1, 'l'), own_photo(2, 'l', 'cov-l2', CV1)])
            remote = cover_catalog(U1, [own_photo(0, 'l', None, STRIPPED), {**item(1, 'l'), 'notes': 'other'},
                                        {**item(2, 'l'), 'coverUpdatedAt': CV2}])
            d = FakeDrive(remote=remote, modified=M1, hold={'download': 1})
            ctx, pg = open_page(b, d, {SETTINGS_KEY: MANUAL, TOKEN_KEY: valid_token(), CATALOG_KEY: local},
                                covers={'l0': ('pending-jpeg', CV1), 'l2': ('l2-jpeg', CV1)})
            check(wait_shown(pg, 'l0', 'pending-jpeg'), 'pending photo shown')
            pg.click('#btn-sync-status')
            check(wait_py(pg, lambda: len(d.held) == 1), 'download held')
            open_editor(pg)
            d.release()
            wait_idle(pg)
            check(baseline(pg) == (M0, U0) and local_stamp(pg) == U0, f'pull held back under the editor ({baseline(pg)})')
            check(cached_cover(pg, 'l0') == {'text': 'pending-jpeg', 'version': CV1}, 'pending photo kept while held back')
            check(cached_cover(pg, 'l2') is not None, 'nothing pruned while held back')
            pg.keyboard.press('Escape')
            check(wait_toast(pg, pull_toast(3)), f'pulled after the editor closed ({toasts(pg)})')
            check(wait_py(pg, lambda: cached_cover(pg, 'l2') is None), "the prune removed l2's photo")
            check(cached_cover(pg, 'l0') == {'text': 'pending-jpeg', 'version': CV1},
                  f'pending photo kept ({cached_cover(pg, "l0")})')
            check(wait_shown(pg, 'l0', 'pending-jpeg'), f'pending photo still shown ({shown_cover(pg, "l0")})')
            reload(pg)  # read from the cache again, now against the pulled (stripped) version
            check(wait_shown(pg, 'l0', 'pending-jpeg'), f'shown after a reload ({shown_cover(pg, "l0")})')
            check(cached_cover(pg, 'l0') == {'text': 'pending-jpeg', 'version': CV1}, 'still cached after the reload')
            check(not d.kinds('cover-download'), f'no cover download ({d.kinds("cover-download")})')

        with scenario('126. one download per photo: repeated renders share a held download'):
            local = cover_catalog(U0, [own_photo(0, 'l', 'cov-l0', CV2), item(1, 'l')])  # Drive moved on to CV2
            d = FakeDrive(remote=local, modified=M0, covers={'cov-l0': photo('new-jpeg')}, hold={'cover-download': 1})
            ctx, pg = open_page(b, d, {SETTINGS_KEY: MANUAL, TOKEN_KEY: valid_token(), CATALOG_KEY: local},
                                covers={'l0': ('old-jpeg', CV1)})
            check(wait_py(pg, lambda: len(d.held) == 1), 'download of the current photo held')
            check(wait_shown(pg, 'l0', 'old-jpeg'), f'the old photo stays visible meanwhile ({shown_cover(pg, "l0")})')
            pg.fill('#search-input', 'L')
            pg.fill('#search-input', '')
            quiet(pg)
            check(len(d.kinds('cover-download')) == 1, f'renders share the download ({len(d.kinds("cover-download"))})')
            check(shown_cover(pg, 'l0') == 'old-jpeg', 'old photo still shown')
            d.release()
            check(wait_shown(pg, 'l0', 'new-jpeg'), f'swapped to the new photo ({shown_cover(pg, "l0")})')
            check(cached_cover(pg, 'l0') == {'text': 'new-jpeg', 'version': CV2}, f'cached ({cached_cover(pg, "l0")})')
            check(len(d.kinds('cover-download')) == 1, 'still one download')

            print('126b. the editor saves a new photo while an older download is held')
            d = FakeDrive(remote=local, modified=M0, covers={'cov-l0': photo('new-jpeg')}, hold={'cover-download': 1, 'cover': 1})
            ctx, pg = open_page(b, d, {SETTINGS_KEY: MANUAL, TOKEN_KEY: valid_token(), CATALOG_KEY: local},
                                covers={'l0': ('old-jpeg', CV1)})
            check(wait_py(pg, lambda: len(d.held) == 1), 'download held')
            set_photo_and_save(pg, 'l0')
            check(wait_py(pg, lambda: len(d.held) == 2), 'photo upload of the editor held')
            mine = (cached_cover(pg, 'l0') or {}).get('version')
            check(mine not in (None, CV1, CV2), f'editor stored its photo ({mine})')
            d.release('cover-download')
            quiet(pg)
            check((cached_cover(pg, 'l0') or {}).get('version') == mine, f'the late download did not overwrite it ({(cached_cover(pg, "l0") or {}).get("version")})')
            d.release('cover')
            wait_js(pg, "!document.getElementById('media-modal').open")
            check((local_item(pg, 'l0') or {}).get('coverUpdatedAt') == mine, 'catalog holds the editor\'s version')
            check(wait_py(pg, lambda: shown_cover(pg, 'l0') not in (None, 'old-jpeg', 'new-jpeg', 'revoked blob URL')),
                  'the card shows the new photo')
            cached = cached_cover(pg, 'l0') or {}
            check(cached.get('version') == mine and cached.get('text') not in ('old-jpeg', 'new-jpeg'), 'cache holds the new photo')

            print('126c. a prune running while the editor saves a photo onto an item keeps the new entry')
            local = cover_catalog(U0, [own_photo(0, 'l', 'cov-l0', CV1), own_photo(1, 'l', 'cov-l1', CV1)])
            remote = cover_catalog(U1, [{**item(0, 'l'), 'coverUpdatedAt': CV2}, {**item(1, 'l'), 'coverUpdatedAt': CV2}])
            d = FakeDrive(remote=remote, modified=M1, hold={'cover': 1})
            ctx, pg = open_page(b, d, {SETTINGS_KEY: MANUAL, TOKEN_KEY: valid_token(), CATALOG_KEY: local},
                                covers={'l0': ('l0-jpeg', CV1), 'l1': ('l1-jpeg', CV1)})
            pg.evaluate(HOLD_CACHE_DELETES)  # the prune's first delete (l0) waits at the gate
            pg.click('#btn-sync-status')
            check(wait_toast(pg, pull_toast(2)), f'pulled ({toasts(pg)})')
            quiet(pg)
            check(cached_cover(pg, 'l0') is not None, "l0's delete waits at the gate")
            set_photo_and_save(pg, 'l1')
            check(wait_py(pg, lambda: len(d.held) == 1), 'photo upload of the editor held (save in progress)')
            mine = (cached_cover(pg, 'l1') or {}).get('version')
            check(mine not in (None, CV1, CV2), f'editor stored its photo ({mine})')
            pg.evaluate(OPEN_CACHE_DELETES)
            check(wait_py(pg, lambda: cached_cover(pg, 'l0') is None), 'the prune went on (l0 deleted)')
            quiet(pg)
            check((cached_cover(pg, 'l1') or {}).get('version') == mine, f"the prune kept the editor's photo ({(cached_cover(pg, 'l1') or {}).get('version')})")
            d.release('cover')
            wait_js(pg, "!document.getElementById('media-modal').open")
            check((local_item(pg, 'l1') or {}).get('coverUpdatedAt') == mine, 'catalog holds the new photo')
            check((cached_cover(pg, 'l1') or {}).get('version') == mine, 'still cached')

            print('126d. a pull to a newer version while the download of the older one is held')
            local = cover_catalog(U0, [own_photo(0, 'l', 'cov-l0', CV1)])
            d = FakeDrive(remote=local, modified=M0, covers={'cov-l0': photo('v1-jpeg')}, hold={'cover-download': [1]})
            ctx, pg = open_page(b, d, {SETTINGS_KEY: MANUAL, TOKEN_KEY: valid_token(), CATALOG_KEY: local})
            check(wait_py(pg, lambda: len(d.held) == 1), 'download of CV1 held')
            d.push_from_other_device(cover_catalog(U1, [own_photo(0, 'l', 'cov-l0', CV2, notes='x')]), M1)
            d.covers['cov-l0'] = photo('v2-jpeg')
            pg.click('#btn-sync-status')
            check(wait_toast(pg, pull_toast(1)), f'pulled ({toasts(pg)})')
            check(wait_shown(pg, 'l0', 'v2-jpeg'), f'the newer photo is shown ({shown_cover(pg, "l0")})')
            d.release()
            quiet(pg)
            check(cached_cover(pg, 'l0') == {'text': 'v2-jpeg', 'version': CV2}, f'the late older download is dropped ({cached_cover(pg, "l0")})')
            check(shown_cover(pg, 'l0') == 'v2-jpeg', f'and not shown ({shown_cover(pg, "l0")})')
            check(len(d.kinds('cover-download')) == 2, f'two downloads ({len(d.kinds("cover-download"))})')

        with scenario('127. the new photo cannot be downloaded yet: the old one stays until it can (Q36)'):
            local = cover_catalog(U0, [own_photo(0, 'l', 'cov-l0', CV1)])
            remote = cover_catalog(U1, [own_photo(0, 'l', 'cov-l0', CV2, notes='x')])
            d = FakeDrive(remote=remote, modified=M1, covers={'cov-l0': photo('new-jpeg')})
            d.cover_status = 503
            ctx, pg = open_page(b, d, {SETTINGS_KEY: MANUAL, TOKEN_KEY: valid_token(), CATALOG_KEY: local},
                                covers={'l0': ('old-jpeg', CV1)})
            pg.click('#btn-sync-status')
            check(wait_toast(pg, pull_toast(1)), f'pulled ({toasts(pg)})')
            check(wait_py(pg, lambda: len(d.kinds('cover-download')) == 1), 'download tried')
            quiet(pg)
            check(shown_cover(pg, 'l0') == 'old-jpeg', f'download error: old photo stays ({shown_cover(pg, "l0")})')
            check(cached_cover(pg, 'l0') == {'text': 'old-jpeg', 'version': CV1}, 'old copy kept in the cache')
            d.cover_status = 200
            pg.click('#btn-sync-status')
            check(wait_toast(pg, UP_TO_DATE), f'next sync ({toasts(pg)})')
            check(wait_shown(pg, 'l0', 'new-jpeg'), f'the next sync fetches the new photo ({shown_cover(pg, "l0")})')
            check(cached_cover(pg, 'l0') == {'text': 'new-jpeg', 'version': CV2}, 'cached with its version')

            print('127b. token expires during the download: old photo stays; after reconnecting the new one')
            d = FakeDrive(remote=remote, modified=M1, covers={'cov-l0': photo('new-jpeg')}, hold={'cover-download': [1]})
            ctx, pg = open_page(b, d, {SETTINGS_KEY: MANUAL, TOKEN_KEY: valid_token(), CATALOG_KEY: local},
                                covers={'l0': ('old-jpeg', CV1)})
            pg.click('#btn-sync-status')
            check(wait_py(pg, lambda: len(d.held) == 1), 'download held')
            d.cover_status = 401
            d.release()
            check(wait_label(pg, 'Neu verbinden'), f'badge ({label(pg)})')
            check(shown_cover(pg, 'l0') == 'old-jpeg', f'old photo stays ({shown_cover(pg, "l0")})')
            d.cover_status = 200
            pg.click('#btn-sync-status')  # reconnects with login_hint, then syncs
            check(wait_shown(pg, 'l0', 'new-jpeg'), f'new photo after reconnecting ({shown_cover(pg, "l0")})')

            print('127c. "Trennen" aborts the download: old photo stays, no error; after reconnecting the new one')
            d = FakeDrive(remote=remote, modified=M1, covers={'cov-l0': photo('new-jpeg')}, hold={'cover-download': [1]})
            ctx, pg = open_page(b, d, {SETTINGS_KEY: MANUAL, TOKEN_KEY: valid_token(), CATALOG_KEY: local},
                                covers={'l0': ('old-jpeg', CV1)})
            pg.click('#btn-sync-status')
            check(wait_py(pg, lambda: len(d.held) == 1), 'download held')
            pg.click('#btn-open-settings')
            pg.click('#btn-gdrive-disconnect')
            check(wait_py(pg, lambda: any('alt=media' in u for m, u in d.failed)), f'download aborted ({d.failed})')
            quiet(pg)
            check(shown_cover(pg, 'l0') == 'old-jpeg', f'old photo stays ({shown_cover(pg, "l0")})')
            check(label(pg) == 'Drive getrennt', f'no error badge ({label(pg)})')
            check(toasts(pg) == [pull_toast(1), 'Google-Drive-Verbindung getrennt.'],
                  f'no error toast ({toasts(pg)})')
            pg.click('#btn-gdrive-connect')
            check(wait_shown(pg, 'l0', 'new-jpeg'), f'new photo after reconnecting ({shown_cover(pg, "l0")})')

            print('127d. a download that keeps failing: renders do not retry it, each sync retries it once')
            local = cover_catalog(U0, [own_photo(0, 'l', 'cov-l0', CV2), own_photo(1, 'l', 'cov-l1', CV2)])
            d = FakeDrive(remote=local, modified=M0, covers={'cov-l0': photo('l0-new'), 'cov-l1': photo('l1-new')})
            d.cover_status = 404
            ctx, pg = open_page(b, d, {SETTINGS_KEY: MANUAL, TOKEN_KEY: valid_token(), CATALOG_KEY: local},
                                covers={'l0': ('l0-old', CV1)})  # l1 has no copy here

            def tries(fid):
                return len([u for m, u in d.kinds('cover-download') if f'/{fid}?' in u])
            check(wait_py(pg, lambda: tries('cov-l0') == 1 and tries('cov-l1') == 1), 'one attempt each at startup')
            for n in range(1, 9):
                pg.fill('#search-input', 'L Artist'[:n])
            pg.fill('#search-input', '')
            quiet(pg)
            check((tries('cov-l0'), tries('cov-l1')) == (1, 1), f'renders do not retry ({tries("cov-l0")}, {tries("cov-l1")})')
            check(shown_cover(pg, 'l0') == 'l0-old' and shown_cover(pg, 'l1') is None, 'old photo stays, no photo for l1')
            pg.click('#btn-sync-status')
            check(wait_py(pg, lambda: tries('cov-l0') == 2 and tries('cov-l1') == 2), 'the sync retries each once')
            quiet(pg)
            pg.fill('#search-input', 'L')
            pg.fill('#search-input', '')
            quiet(pg)
            check((tries('cov-l0'), tries('cov-l1')) == (2, 2), f'still no render retry ({tries("cov-l0")}, {tries("cov-l1")})')
            d.cover_status = 200
            pg.click('#btn-sync-status')
            check(wait_shown(pg, 'l0', 'l0-new') and wait_shown(pg, 'l1', 'l1-new'),
                  f'the next sync gets both ({shown_cover(pg, "l0")}, {shown_cover(pg, "l1")})')
            check((tries('cov-l0'), tries('cov-l1')) == (3, 3), f'one try each ({tries("cov-l0")}, {tries("cov-l1")})')

            print('127e. a pull to a newer version: the sync does not retry the older failed one first')
            local = cover_catalog(U0, [own_photo(0, 'l', 'cov-l0', CV2)])
            d = FakeDrive(remote=local, modified=M0, covers={'cov-l0': photo('v2-jpeg')})
            d.cover_status = 404
            ctx, pg = open_page(b, d, {SETTINGS_KEY: MANUAL, TOKEN_KEY: valid_token(), CATALOG_KEY: local},
                                covers={'l0': ('old-jpeg', CV1)})
            check(wait_py(pg, lambda: len(d.kinds('cover-download')) == 1), 'CV2 failed at startup')
            d.cover_status = 200
            d.push_from_other_device(cover_catalog(U1, [own_photo(0, 'l', 'cov-l0', U3, notes='x')]), M1)
            d.covers['cov-l0'] = photo('v3-jpeg')
            pg.click('#btn-sync-status')
            check(wait_shown(pg, 'l0', 'v3-jpeg'), f'the pulled version is shown ({shown_cover(pg, "l0")})')
            quiet(pg)
            check(len(d.kinds('cover-download')) == 2, f'one download for the pulled version only ({len(d.kinds("cover-download"))})')

        with scenario("128. another device's pending photo: no upload of the older local copy, old photo shown"):
            local = cover_catalog(U0, [own_photo(0, 'l', 'cov-l0', CV1)])
            # The other device replaced the photo offline (CV2) and pushed the catalog without it.
            remote = cover_catalog(U1, [own_photo(0, 'l', None, CV2)])
            d = FakeDrive(remote=remote, modified=M1, covers={'cov-l0': photo('old-on-drive')})
            ctx, pg = open_page(b, d, {SETTINGS_KEY: MANUAL, TOKEN_KEY: valid_token(), CATALOG_KEY: local},
                                covers={'l0': ('old-jpeg', CV1)})
            pg.click('#btn-sync-status')
            check(wait_toast(pg, pull_toast(1)), f'pulled ({toasts(pg)})')
            check(wait_shown(pg, 'l0', 'old-jpeg'), f'the old photo is shown ({shown_cover(pg, "l0")})')
            edit_notes(pg, 'l0', 'edit here')
            pg.click('#btn-sync-status')
            check(wait_py(pg, lambda: len(d.uploaded) == 1), 'catalog pushed')
            check(not d.kinds('cover'), f'no cover upload ({d.kinds("cover")})')
            check(d.covers == {'cov-l0': photo('old-on-drive')}, 'Drive photos untouched')
            up = d.uploaded[0]['items'][0]
            check((up.get('hasLocalCover'), up.get('coverDriveFileId'), up.get('coverUpdatedAt')) == (True, None, CV2),
                  f'the pending state stays for the other device ({up})')
            check(cached_cover(pg, 'l0') == {'text': 'old-jpeg', 'version': CV1}, 'old copy kept')
            check(shown_cover(pg, 'l0') == 'old-jpeg', 'old photo still shown')
            check(not d.kinds('cover-download'), 'nothing to download')

        with scenario("129. \"Drive-Version übernehmen\" discards this device's unuploaded photos (Q37)"):
            # l0: photo added here, never uploaded, item not on Drive. l5: photo replaced here (CV2)
            # but not uploaded; Drive still has its older photo (CV1).
            local = cover_catalog(U2, [own_photo(0, 'l', None, CV2), own_photo(5, 'l', None, CV2)])
            remote = cover_catalog(U1, [own_photo(5, 'l', 'cov-l5', CV1), item(1, 'r')])
            d = FakeDrive(remote=remote, modified=M1, covers={'cov-l5': photo('l5-drive')})
            ctx, pg = open_page(b, d, {SETTINGS_KEY: MANUAL, TOKEN_KEY: valid_token(), CATALOG_KEY: local},
                                covers={'l0': ('l0-pending', CV2), 'l5': ('l5-pending', CV2)})
            check(wait_shown(pg, 'l5', 'l5-pending'), 'pending photo shown before the choice')
            pg.click('#btn-sync-status')
            check(wait_conflict(pg), 'conflict dialog')
            pg.click('#btn-conflict-remote')
            check(wait_toast(pg, 'Google-Drive-Version übernommen.'), f'Drive version taken ({toasts(pg)})')
            check(wait_py(pg, lambda: cached_cover(pg, 'l0') is None), "the dropped item's photo is pruned")
            check(wait_shown(pg, 'l5', 'l5-drive'), f"l5 shows Drive's photo ({shown_cover(pg, 'l5')})")
            check(cached_cover(pg, 'l5') == {'text': 'l5-drive', 'version': CV1}, f"and caches it ({cached_cover(pg, 'l5')})")
            check(len(d.kinds('cover-download')) == 1 and not d.kinds('cover'), f'one download, no upload ({d.log})')

        with scenario('131. saving without a photo change keeps coverUpdatedAt (official cover, own photo)'):
            official = 'https://covers.example/l0.jpg'
            local = cover_catalog(U0, [{**item(0, 'l'), 'coverUrl': official}, own_photo(1, 'l', 'cov-l1', CV1)])
            d = FakeDrive(remote=local, modified=M0, covers={'cov-l1': photo('l1-drive')})
            ctx, pg = open_page(b, d, {SETTINGS_KEY: MANUAL, TOKEN_KEY: valid_token(), CATALOG_KEY: local},
                                covers={'l1': ('l1-jpeg', CV1)})
            edit_notes(pg, 'l0', 'official cover item edited')
            edit_notes(pg, 'l1', 'own photo item edited')
            check((local_item(pg, 'l0') or {}).get('coverUpdatedAt') is None, f'official cover: no version ({local_item(pg, "l0")})')
            check((local_item(pg, 'l1') or {}).get('coverUpdatedAt') == CV1, f'own photo: version kept ({local_item(pg, "l1")})')
            check(cached_cover(pg, 'l1') == {'text': 'l1-jpeg', 'version': CV1}, 'cache untouched')
            check(not d.kinds('cover-delete') and not d.kinds('cover'), f'no cover request ({d.log})')
            check(wait_shown(pg, 'l1', 'l1-jpeg') and shown_cover(pg, 'l0') == official, 'covers still shown')

        with scenario('132. Cache API unavailable: downloaded and newly saved photos are still shown (from memory)'):
            local = cover_catalog(U0, [own_photo(0, 'l', 'cov-l0', CV1), item(1, 'l')])
            d = FakeDrive(remote=local, modified=M0, covers={'cov-l0': photo('v1-jpeg')})
            ctx, pg = open_page(b, d, {SETTINGS_KEY: MANUAL, TOKEN_KEY: valid_token(), CATALOG_KEY: local}, init=NO_CACHE_API)
            check(wait_shown(pg, 'l0', 'v1-jpeg'), f'downloaded photo shown without a cache ({shown_cover(pg, "l0")})')
            check(pg.evaluate('window.__cacheOpens') > 0, 'the app tried the Cache API')
            check(len(d.kinds('cover-download')) == 1, f'one download ({len(d.kinds("cover-download"))})')
            d.push_from_other_device(cover_catalog(U1, [own_photo(0, 'l', 'cov-l0', CV2), item(1, 'l')]), M1)
            d.covers['cov-l0'] = photo('v2-jpeg')
            pg.click('#btn-sync-status')
            check(wait_toast(pg, pull_toast(2)), f'pulled ({toasts(pg)})')
            check(wait_shown(pg, 'l0', 'v2-jpeg'), f'the replaced photo is shown ({shown_cover(pg, "l0")})')
            check(len(d.kinds('cover-download')) == 2, f'one more download ({len(d.kinds("cover-download"))})')
            set_photo_and_save(pg, 'l1')
            wait_js(pg, "!document.getElementById('media-modal').open")
            check(wait_py(pg, lambda: shown_cover(pg, 'l1') not in (None, 'revoked blob URL')), 'a new own photo is shown')
            check(len(d.kinds('cover')) == 1, f'and uploaded ({d.kinds("cover")})')
            check(SESSION_ONLY not in toasts(pg) and not pg.locator('.toast-warning').count(), f'uploaded: no warning ({toasts(pg)})')

            print('132b. no device storage and not on Drive: the session-only warning (Q38)')
            local = cover_catalog(U0, [item(0, 'l'), item(1, 'l')])
            ctx, pg = open_page(b, FakeDrive(remote=local, modified=M0),
                                {SETTINGS_KEY: MANUAL, CATALOG_KEY: local}, init=NO_CACHE_API)  # no token
            set_photo_and_save(pg, 'l0')
            check(wait_js(pg, f"[...document.querySelectorAll('.toast.toast-warning')].some((t) => t.textContent === {json.dumps(SESSION_ONLY)})"),
                  f'not connected: warning toast ({toasts(pg)})')
            check(wait_py(pg, lambda: shown_cover(pg, 'l0') not in (None, 'revoked blob URL')), 'photo shown for the session')
            look = """() => {
              const t = document.querySelector('.toast.toast-warning');
              const probe = document.createElement('div');
              probe.style.color = 'var(--accent)';
              document.body.appendChild(probe);
              const accent = getComputedStyle(probe).color;
              probe.remove();
              return { border: getComputedStyle(t).borderLeftColor, accent, icon: getComputedStyle(t, '::before').content };
            }"""
            dark = pg.evaluate(look)
            pg.evaluate("document.documentElement.dataset.theme = 'light'")
            light = pg.evaluate(look)
            check(dark['border'] != dark['accent'] and light['border'] != light['accent'] and dark['border'] != light['border'],
                  f'warning color differs from the accent in both themes ({dark}, {light})')
            check(dark['icon'] not in ('none', 'normal', ''), f'warning icon ({dark["icon"]})')
            pg.wait_for_timeout(5000)
            check(SESSION_ONLY in toasts(pg) and 'Änderungen gespeichert.' not in toasts(pg),
                  f'the warning stays longer than other toasts ({toasts(pg)})')
            d = FakeDrive(remote=local, modified=M0)
            ctx, pg = open_page(b, d, {SETTINGS_KEY: MANUAL, TOKEN_KEY: valid_token(), CATALOG_KEY: local}, init=NO_CACHE_API)
            d.offline = True  # the photo upload fails
            set_photo_and_save(pg, 'l0')
            check(wait_toast(pg, SESSION_ONLY), f'upload failed: warning toast ({toasts(pg)})')
            print('132c. stored on the device but offline: no warning')
            ctx, pg = open_page(b, FakeDrive(remote=local, modified=M0), {SETTINGS_KEY: MANUAL, CATALOG_KEY: local})
            set_photo_and_save(pg, 'l0')
            check(wait_toast(pg, 'Änderungen gespeichert.'), f'saved ({toasts(pg)})')
            quiet(pg)
            check(SESSION_ONLY not in toasts(pg), f'no warning ({toasts(pg)})')
            check((cached_cover(pg, 'l0') or {}).get('version') is not None, 'stored in the cache')

            print('132d. the session-only photo is uploaded by the next sync, from memory')
            d = FakeDrive(remote=local, modified=M0)
            ctx, pg = open_page(b, d, {SETTINGS_KEY: MANUAL, TOKEN_KEY: valid_token(), CATALOG_KEY: local}, init=NO_CACHE_API)
            d.offline = True
            set_photo_and_save(pg, 'l0')
            check(wait_toast(pg, SESSION_ONLY), f'warning toast ({toasts(pg)})')
            mine = (local_item(pg, 'l0') or {}).get('coverUpdatedAt')
            warnings_before = toasts(pg).count(SESSION_ONLY)
            d.offline = False
            pg.click('#btn-sync-status')
            check(wait_toast(pg, 'Katalog auf Google Drive gespeichert.'), f'pushed ({toasts(pg)})')
            check(len(d.kinds('cover')) == 1, f'exactly one photo upload ({d.kinds("cover")})')
            check(b'JFIF' in d.cover_bodies[-1], 'the new photo was uploaded')
            up = next(i for i in d.uploaded[-1]['items'] if i['id'] == 'l0')
            check((up.get('coverDriveFileId'), up.get('coverUpdatedAt')) == (d.cover_ids.get('l0', 'no upload'), mine), f'pushed item is on Drive ({up})')
            check(toasts(pg).count(SESSION_ONLY) <= warnings_before, f'no new warning ({toasts(pg)})')
            check(shown_cover(pg, 'l0') not in (None, 'revoked blob URL'), 'photo still shown')
            pg.click('#btn-sync-status')
            check(wait_toast(pg, UP_TO_DATE), 'next sync: nothing left to do')
            check(len(d.kinds('cover')) == 1, f'no second photo upload ({d.kinds("cover")})')

            print('132e. the Cache API cannot store the new photo (old entry stays): uploaded from memory')
            local = cover_catalog(U0, [own_photo(0, 'l', 'cov-l0', CV1), item(1, 'l')])
            d = FakeDrive(remote=local, modified=M0, covers={'cov-l0': photo('old-drive')})
            ctx, pg = open_page(b, d, {SETTINGS_KEY: MANUAL, TOKEN_KEY: valid_token(), CATALOG_KEY: local},
                                covers={'l0': ('old-jpeg', CV1)}, init=FAILING_CACHE_PUT)
            pg.evaluate("() => { window.__failCachePut = true; }")
            d.offline = True
            set_photo_and_save(pg, 'l0')
            check(wait_toast(pg, SESSION_ONLY), f'warning toast ({toasts(pg)})')
            check(cached_cover(pg, 'l0') == {'text': 'old-jpeg', 'version': CV1}, 'the cache still holds the old photo')
            mine = (local_item(pg, 'l0') or {}).get('coverUpdatedAt')
            d.offline = False
            pg.click('#btn-sync-status')
            check(wait_toast(pg, 'Katalog auf Google Drive gespeichert.'), f'pushed ({toasts(pg)})')
            check(len(d.kinds('cover')) == 1 and b'old-jpeg' not in d.cover_bodies[-1] and b'JFIF' in d.cover_bodies[-1],
                  f'the new photo was uploaded, not the old cached one ({d.kinds("cover")})')
            up = next(i for i in d.uploaded[-1]['items'] if i['id'] == 'l0')
            check((up.get('coverDriveFileId'), up.get('coverUpdatedAt')) == (d.cover_ids.get('l0', 'no upload'), mine), f'pushed item is on Drive ({up})')

        with scenario('132h. session-only photos follow the catalog: kept when a pull or import keeps them, dropped otherwise'):
            local = cover_catalog(U0, [item(0, 'l'), item(1, 'l')])
            d = FakeDrive(remote=local, modified=M0)
            pg, mine = session_only_photo(b, d, local)
            d.cover_upload_errors.append(503)
            pg.click('#btn-sync-status')
            check(wait_py(pg, lambda: len(d.uploaded) == 1), 'pushed as pending')
            other = {**d.remote, 'updatedAt': U3,
                     'items': [{**i, 'notes': 'other'} if i['id'] == 'l1' else i for i in d.remote['items']]}
            d.push_from_other_device(other, M2)
            pg.click('#btn-sync-status')
            check(wait_py(pg, lambda: (local_item(pg, 'l1') or {}).get('notes') == 'other'), 'pulled; l0 stays pending')
            edit_notes(pg, 'l1', 'local edit')  # uploads happen with a push
            pg.click('#btn-sync-status')
            check(wait_py(pg, lambda: len(d.uploaded) == 2), 'pushed')
            check(len(d.cover_ok_bodies) == 1 and b'JFIF' in d.cover_ok_bodies[0], 'the kept photo is uploaded from memory')
            up = pushed_item(d, 'l0') or {}
            check((up.get('coverDriveFileId'), up.get('coverUpdatedAt')) == (d.cover_ids.get('l0', 'no upload'), mine), f'pushed with its Drive ID ({up})')

            print('132h-2. a pull with another version of the photo drops it ("Drive-Version übernehmen")')
            d = FakeDrive(remote=local, modified=M0)
            pg, mine = session_only_photo(b, d, local)
            d.push_from_other_device(cover_catalog(U1, [own_photo(0, 'l', None, CV2), item(1, 'l')]), M1)
            pg.click('#btn-sync-status')
            check(wait_conflict(pg), 'conflict dialog')
            pg.click('#btn-conflict-remote')
            check(wait_toast(pg, 'Google-Drive-Version übernommen.'), f'Drive version taken ({toasts(pg)})')
            edit_notes(pg, 'l1', 'after the pull')
            pg.click('#btn-sync-status')
            check(wait_py(pg, lambda: len(d.uploaded) == 1), 'pushed')
            check(not d.cover_ok_bodies and len(d.kinds('cover')) == 1, f'no photo upload ({d.kinds("cover")})')
            up = pushed_item(d, 'l0') or {}
            check((up.get('coverDriveFileId'), up.get('coverUpdatedAt')) == (None, CV2), f"the other device's pending photo stays ({up})")

            print('132h-3. a JSON import of the same photo keeps it')
            d = FakeDrive(remote=local, modified=M0)
            pg, mine = session_only_photo(b, d, local)
            pg.click('#btn-open-settings')
            exported = json.loads(download_text(pg, '#btn-export-json'))
            pg.keyboard.press('Escape')
            import_catalog(pg, exported)
            pg.click('#btn-sync-status')
            check(wait_py(pg, lambda: len(d.uploaded) == 1), 'pushed')
            check(len(d.cover_ok_bodies) == 1 and b'JFIF' in d.cover_ok_bodies[0], 'the kept photo is uploaded')

            print('132h-4. an import with another version, or the demo, drops it')
            for label_, replace in (('import of another version', True), ('demo', False)):
                d = FakeDrive(remote=local, modified=M0)
                pg, mine = session_only_photo(b, d, local)
                pg.click('#btn-open-settings')
                exported = json.loads(download_text(pg, '#btn-export-json'))
                pg.keyboard.press('Escape')
                if replace:
                    import_catalog(pg, {**exported, 'items': [{**i, 'coverUpdatedAt': CV2} if i['id'] == 'l0' else i
                                                              for i in exported['items']]})
                else:
                    pg.click('#btn-open-settings')
                    pg.click('#btn-load-demo')  # confirm() is accepted
                    check(wait_cards(pg, 6), 'demo loaded')
                import_catalog(pg, exported)  # the photo's own version again
                pg.click('#btn-sync-status')
                check(wait_py(pg, lambda: len(d.uploaded) == 1), f'{label_}: pushed')
                check(not d.cover_ok_bodies, f'{label_}: the dropped photo is not uploaded ({len(d.cover_ok_bodies)})')

        with scenario('132i. session-only photos are cleared with the photo, the item and "Leeren", kept through "Trennen"'):
            local = cover_catalog(U0, [item(0, 'l'), item(1, 'l')])
            for label_ in ('photo removed', 'official cover', 'item deleted'):
                d = FakeDrive(remote=local, modified=M0)
                pg, mine = session_only_photo(b, d, local)
                pg.click('#btn-open-settings')
                exported = json.loads(download_text(pg, '#btn-export-json'))
                pg.keyboard.press('Escape')
                pg.click('.media-card[data-item-id="l0"]')
                wait_js(pg, "document.getElementById('media-modal').open")
                if label_ == 'photo removed':
                    pg.click('#btn-remove-cover')
                    pg.click('#btn-save-media')
                elif label_ == 'official cover':
                    pg.route('https://itunes.apple.com/**', lambda route: route.fulfill(
                        status=200, headers={'Access-Control-Allow-Origin': '*', 'Content-Type': 'application/json'},
                        body=json.dumps({'results': [{'artistName': 'L Artist', 'collectionName': 'L Title 0',
                                                      'artworkUrl100': 'https://covers.example/l0/100x100bb.jpg'}] * 3})))
                    pg.click('#btn-search-cover')
                    pg.click('.cover-result-btn')
                    pg.click('#btn-save-media')
                else:
                    pg.click('#btn-delete-media')  # confirm() is accepted
                wait_js(pg, "!document.getElementById('media-modal').open")
                import_catalog(pg, exported)  # a backup that still has the photo pending
                pg.click('#btn-sync-status')
                check(wait_py(pg, lambda: len(d.uploaded) == 1), f'{label_}: pushed')
                check(not d.cover_ok_bodies, f'{label_}: the cleared photo is not uploaded')

            print('132i-2. "Lokalen Katalog leeren" clears it')
            d = FakeDrive(remote=local, modified=M0)
            pg, mine = session_only_photo(b, d, local)
            d.cover_upload_errors.append(503)
            pg.click('#btn-sync-status')
            check(wait_py(pg, lambda: len(d.uploaded) == 1), 'pushed as pending')
            pg.click('#btn-open-settings')
            pg.click('#btn-clear-local')  # confirm() is accepted
            pg.click('#btn-sync-status')
            check(wait_cards(pg, 2), 'pulled back, l0 pending with the same version')
            edit_notes(pg, 'l1', 'after "Leeren"')
            pg.click('#btn-sync-status')
            check(wait_py(pg, lambda: len(d.uploaded) == 2), 'pushed')
            check(not d.cover_ok_bodies, f'the cleared photo is not uploaded ({len(d.cover_ok_bodies)})')

            print('132i-3. "Trennen" and reconnect keep it: one upload of the new photo')
            d = FakeDrive(remote=local, modified=M0)
            pg, mine = session_only_photo(b, d, local)
            pg.click('#btn-open-settings')
            pg.click('#btn-gdrive-disconnect')
            pg.click('#btn-gdrive-connect')
            check(wait_conflict(pg), 'first sync after reconnecting asks')
            pg.click('#btn-conflict-local')
            check(wait_py(pg, lambda: len(d.uploaded) == 1), 'pushed')
            check(len(d.cover_ok_bodies) == 1 and b'JFIF' in d.cover_ok_bodies[0], 'one upload of the new photo')
            check((pushed_item(d, 'l0') or {}).get('coverDriveFileId') == d.cover_ids.get('l0', 'no upload'), 'pushed with its Drive ID')

        with scenario('133. Drive IDs of an upload pass are applied at its end, only in its epoch'):
            local = cover_catalog(U2, [own_photo(0, 'l', None, CV1), item(1, 'l'), own_photo(2, 'l', None, CV1)])
            d = FakeDrive(remote=cover_catalog(U0, [item(0, 'l'), item(1, 'l'), item(2, 'l')]), modified=M0,
                          hold={'cover': [2]})
            ctx, pg = open_page(b, d, {SETTINGS_KEY: MANUAL, TOKEN_KEY: valid_token(), CATALOG_KEY: local},
                                covers={'l0': ('l0-photo', CV1), 'l2': ('l2-photo', CV1)})
            pg.click('#btn-sync-status')  # local edits: a push, which uploads the pending photos first
            check(wait_py(pg, lambda: len(d.held) == 1), 'first photo uploaded, second held')
            check(len(d.cover_ok_bodies) == 1 and b'l0-photo' in d.cover_ok_bodies[0], "l0's photo is on Drive")
            check((local_item(pg, 'l0') or {}).get('coverDriveFileId') is None, 'its Drive ID is not stored while the pass runs')
            pg.click('#btn-open-settings')
            in_memory = json.loads(download_text(pg, '#btn-export-json'))  # the export shows the live catalog
            check(next(i for i in in_memory['items'] if i['id'] == 'l0').get('coverDriveFileId') is None,
                  'nor applied in memory')
            pg.click('#btn-gdrive-disconnect')
            pg.keyboard.press('Escape')
            d.release()
            quiet(pg)
            edit_notes(pg, 'l1', 'after "Trennen"')  # saves the catalog
            check((local_item(pg, 'l0') or {}).get('coverDriveFileId') is None, "the old pass's Drive ID is not applied")
            check(not d.uploaded, 'nothing pushed')
            print('133b. the push path applies the Drive IDs')
            pg.click('#btn-open-settings')
            pg.click('#btn-gdrive-connect')
            check(wait_conflict(pg), 'first sync after reconnecting asks')
            pg.click('#btn-conflict-local')
            check(wait_py(pg, lambda: len(d.uploaded) == 1), 'pushed')
            ids = (d.cover_ids.get('l0'), d.cover_ids.get('l2'))
            check(None not in ids and ids[0] != ids[1], f'two photo files on Drive ({ids})')
            check(((pushed_item(d, 'l0') or {}).get('coverDriveFileId'), (pushed_item(d, 'l2') or {}).get('coverDriveFileId')) == ids,
                  'each item pushed with its own Drive ID')
            check(((local_item(pg, 'l0') or {}).get('coverDriveFileId'), (local_item(pg, 'l2') or {}).get('coverDriveFileId')) == ids,
                  'and saved locally')

            print('133c. a result for a photo the editor replaced during the upload is not applied')
            local = cover_catalog(U2, [own_photo(0, 'l', None, CV1), item(1, 'l')])
            d = FakeDrive(remote=cover_catalog(U0, [item(0, 'l'), item(1, 'l')]), modified=M0, hold={'cover': [1]})
            ctx, pg = open_page(b, d, {SETTINGS_KEY: MANUAL, TOKEN_KEY: valid_token(), CATALOG_KEY: local},
                                covers={'l0': ('old-photo', CV1)})
            pg.click('#btn-sync-status')
            check(wait_py(pg, lambda: len(d.held) == 1), "the push's upload of the old photo held")
            d.cover_upload_errors.append(503)  # the editor's own upload of the new photo fails
            set_photo_and_save(pg, 'l0')
            wait_js(pg, "!document.getElementById('media-modal').open")
            mine = (local_item(pg, 'l0') or {}).get('coverUpdatedAt')
            d.release()
            check(wait_py(pg, lambda: len(d.uploaded) == 1), 'pushed')
            check(len(d.cover_ok_bodies) == 2 and b'old-photo' in d.cover_ok_bodies[0] and b'JFIF' in d.cover_ok_bodies[1],
                  f'the new photo is uploaded too ({len(d.cover_ok_bodies)})')
            up = pushed_item(d, 'l0') or {}
            check((up.get('coverDriveFileId'), up.get('coverUpdatedAt')) == ('cover-file-2', mine),
                  f"pushed with the new photo's file, not the old one's cover-file-1 ({up})")

        with scenario('134. the editor keeps a Drive ID that was set while it was open (intent, not IDs)'):
            local = cover_catalog(U0, [item(0, 'l'), item(1, 'l')])
            d = FakeDrive(remote=local, modified=M0, hold={'cover': [2]})
            d.cover_upload_errors.append(503)  # the editor's own upload fails: the photo is only in memory
            ctx, pg = open_page(b, d, {SETTINGS_KEY: BASELINE, TOKEN_KEY: valid_token(), CATALOG_KEY: local}, init=NO_CACHE_API)
            set_photo_and_save(pg, 'l0')
            check(wait_toast(pg, SESSION_ONLY), 'session-only photo')
            check(wait_py(pg, lambda: len(d.held) == 1, timeout=6), "the save's automatic push uploads it (held)")
            pg.click('.media-card[data-item-id="l0"]')
            wait_js(pg, "document.getElementById('media-modal').open")
            d.release()  # the Drive ID is set while the editor is open
            check(wait_py(pg, lambda: len(d.uploaded) == 1), 'pushed with the Drive ID')
            check((pushed_item(d, 'l0') or {}).get('coverDriveFileId') == d.cover_ids.get('l0', 'no upload'), 'Drive ID on Drive')
            pg.fill('#field-notes', 'edited after the upload')
            pg.click('#btn-save-media')
            wait_js(pg, "!document.getElementById('media-modal').open")
            it = local_item(pg, 'l0') or {}
            check((it.get('coverDriveFileId'), it.get('hasLocalCover'), it.get('notes')) == (d.cover_ids.get('l0', 'no upload'), True, 'edited after the upload'),
                  f'the notes change keeps the Drive ID ({it.get("coverDriveFileId")})')
            check(wait_py(pg, lambda: len(d.uploaded) == 2, timeout=6), 'the notes change is pushed')
            up = pushed_item(d, 'l0') or {}
            check((up.get('coverDriveFileId'), up.get('notes')) == (d.cover_ids.get('l0', 'no upload'), 'edited after the upload'), f'with the Drive ID ({up})')
            check(len(d.cover_ok_bodies) == 1, 'the photo is not uploaded again')

        with scenario('135. Drive answers with something that is not an image: the old photo stays, a later sync retries'):
            local = cover_catalog(U0, [own_photo(0, 'l', 'cov-l0', CV1)])
            remote = cover_catalog(U1, [own_photo(0, 'l', 'cov-l0', CV2, notes='x')])
            for label_, body in (('invalid bytes', b'not an image'), ('empty body', b'')):
                d = FakeDrive(remote=remote, modified=M1, covers={'cov-l0': body})
                ctx, pg = open_page(b, d, {SETTINGS_KEY: MANUAL, TOKEN_KEY: valid_token(), CATALOG_KEY: local},
                                    covers={'l0': ('old-jpeg', CV1)})
                pg.click('#btn-sync-status')
                check(wait_toast(pg, pull_toast(1)), f'{label_}: pulled ({toasts(pg)})')
                check(wait_py(pg, lambda: len(d.kinds('cover-download')) == 1), f'{label_}: downloaded')
                quiet(pg)
                check(shown_cover(pg, 'l0') == 'old-jpeg', f'{label_}: the old photo stays ({shown_cover(pg, "l0")})')
                check(cached_cover(pg, 'l0') == {'text': 'old-jpeg', 'version': CV1}, f'{label_}: cache unchanged ({cached_cover(pg, "l0")})')
            d.covers['cov-l0'] = photo('new-jpeg')
            pg.click('#btn-sync-status')
            check(wait_shown(pg, 'l0', 'new-jpeg'), f'the next sync gets the valid photo ({shown_cover(pg, "l0")})')
            check(cached_cover(pg, 'l0') == {'text': 'new-jpeg', 'version': CV2}, 'and caches it')

        with scenario('136. a download whose epoch ended is not cached, shown or reused'):
            local = cover_catalog(U0, [own_photo(0, 'l', 'cov-l0', CV1)])
            remote = cover_catalog(U1, [own_photo(0, 'l', 'cov-l0', CV2, notes='x')])
            d = FakeDrive(remote=remote, modified=M1, covers={'cov-l0': photo('new-jpeg')})
            ctx, pg = open_page(b, d, {SETTINGS_KEY: MANUAL, TOKEN_KEY: valid_token(), CATALOG_KEY: local},
                                covers={'l0': ('old-jpeg', CV1)}, init=DECODE_GATE)
            pg.evaluate(HOLD_DECODES)
            pg.click('#btn-sync-status')
            check(wait_toast(pg, pull_toast(1)), f'pulled ({toasts(pg)})')
            check(wait_py(pg, lambda: len(d.kinds('cover-download')) == 1), 'downloaded; its decode check waits')
            pg.click('#btn-open-settings')
            pg.click('#btn-gdrive-disconnect')  # the request has finished: nothing left to abort
            pg.click('#btn-gdrive-connect')     # a new epoch syncs and wants the same photo version
            check(wait_py(pg, lambda: len(d.kinds('cover-download')) == 2), 'the new epoch downloads it again (no reuse)')
            pg.evaluate(OPEN_DECODES)
            check(wait_shown(pg, 'l0', 'new-jpeg'), f'the new epoch shows it ({shown_cover(pg, "l0")})')
            check(cached_cover(pg, 'l0') == {'text': 'new-jpeg', 'version': CV2}, 'and caches it')

            print('136b. "Trennen" while the decode check waits: the old pass caches and shows nothing')
            d = FakeDrive(remote=remote, modified=M1, covers={'cov-l0': photo('new-jpeg')})
            ctx, pg = open_page(b, d, {SETTINGS_KEY: MANUAL, TOKEN_KEY: valid_token(), CATALOG_KEY: local},
                                covers={'l0': ('old-jpeg', CV1)}, init=DECODE_GATE)
            pg.evaluate(HOLD_DECODES)
            pg.click('#btn-sync-status')
            check(wait_py(pg, lambda: len(d.kinds('cover-download')) == 1), 'downloaded; its decode check waits')
            pg.click('#btn-open-settings')
            pg.click('#btn-gdrive-disconnect')
            pg.evaluate(OPEN_DECODES)
            quiet(pg)
            check(shown_cover(pg, 'l0') == 'old-jpeg', f'nothing shown from the old epoch ({shown_cover(pg, "l0")})')
            check(cached_cover(pg, 'l0') == {'text': 'old-jpeg', 'version': CV1}, f'nothing cached ({cached_cover(pg, "l0")})')

        with scenario('137. the catalog cannot be stored after a photo upload: the photo stays pending, the next push finishes'):
            local = cover_catalog(U0, [item(0, 'l'), item(1, 'l')])
            d = FakeDrive(remote=local, modified=M0)
            ctx, pg = open_page(b, d, {SETTINGS_KEY: MANUAL, TOKEN_KEY: valid_token(), CATALOG_KEY: local},
                                init=NO_CACHE_API + FAIL_CATALOG_WRITES)
            d.cover_upload_errors.append(503)  # the editor's own upload fails: the photo is only in memory
            set_photo_and_save(pg, 'l0')
            check(wait_toast(pg, SESSION_ONLY), 'session-only photo')
            pg.evaluate('window.__failCatalogWrites = 1')
            pg.click('#btn-sync-status')
            check(wait_label(pg, 'Sync-Fehler'), f'the push fails ({label(pg)})')
            check(wait_toast(pg, 'Katalog konnte auf diesem Gerät nicht gespeichert werden.'), f'German error ({toasts(pg)})')
            check(len(d.cover_ok_bodies) == 1 and not d.uploaded, 'photo on Drive, catalog not pushed')
            check((local_item(pg, 'l0') or {}).get('coverDriveFileId') is None, 'stored catalog unchanged')
            pg.click('#btn-sync-status')
            check(wait_py(pg, lambda: len(d.uploaded) == 1), 'the next push goes through')
            check(len(d.cover_ok_bodies) == 2 and b'JFIF' in d.cover_ok_bodies[1], 'the photo is uploaded again from memory')
            drive_id = d.cover_ids.get('l0', 'no upload')
            check((pushed_item(d, 'l0') or {}).get('coverDriveFileId') == drive_id, f'pushed with its Drive ID ({drive_id})')
            check((local_item(pg, 'l0') or {}).get('coverDriveFileId') == drive_id, 'and stored on this device')
            reload(pg)
            check(wait_py(pg, lambda: shown_cover(pg, 'l0') not in (None, 'broken image', 'revoked blob URL')),
                  'after a reload the photo comes from Drive')

        with scenario('138. "Drive-Version übernehmen" retries a Drive photo whose earlier download failed'):
            local = cover_catalog(U0, [own_photo(0, 'l', 'cov-l0', CV1), item(1, 'l')])
            d = FakeDrive(remote=local, modified=M0, covers={'cov-l0': photo('drive-v1')})
            d.cover_status = 503  # the startup download of V1 fails
            ctx, pg = open_page(b, d, {SETTINGS_KEY: MANUAL, TOKEN_KEY: valid_token(), CATALOG_KEY: local})
            check(wait_py(pg, lambda: len(d.kinds('cover-download')) == 1), 'V1 failed to download')
            d.cover_upload_errors.append(503)  # a new local photo (V2) stays pending
            set_photo_and_save(pg, 'l0')
            wait_js(pg, "!document.getElementById('media-modal').open")
            check(wait_py(pg, lambda: shown_cover(pg, 'l0') not in (None, 'broken image', 'drive-v1')), 'V2 shown')
            d.push_from_other_device(cover_catalog(U1, [own_photo(0, 'l', 'cov-l0', CV1),
                                                        {**item(1, 'l'), 'notes': 'other'}]), M1)
            d.cover_status = 200
            pg.click('#btn-sync-status')
            check(wait_conflict(pg), 'conflict dialog')
            pg.click('#btn-conflict-remote')
            check(wait_toast(pg, 'Google-Drive-Version übernommen.'), f'Drive version taken ({toasts(pg)})')
            check(wait_shown(pg, 'l0', 'drive-v1'), f"Drive's photo is fetched and shown ({shown_cover(pg, 'l0')})")
            check(cached_cover(pg, 'l0') == {'text': 'drive-v1', 'version': CV1}, 'and cached')

        with scenario('139. a retried photo arrives while its editor is open: the empty preview shows it'):
            local = cover_catalog(U0, [own_photo(0, 'l', 'cov-l0', CV1), item(1, 'l')])
            preview = """async () => {
              const img = document.querySelector('#media-cover-preview img');
              if (!img) return null;
              const src = img.getAttribute('src');
              if (!(await img.decode().then(() => true, () => false))) return 'broken image';
              if (src.startsWith('data:')) return 'picked photo';
              const m = /fixture:([^;]+);/.exec(await (await fetch(src)).text());
              return m ? m[1] : 'other';
            }"""
            for picks_photo in (False, True):
                d = FakeDrive(remote=local, modified=M0, covers={'cov-l0': photo('drive-v1')}, hold={'meta': [1]})
                d.cover_status = 404  # the first download fails: no copy, the card and the editor show none
                ctx, pg = open_page(b, d, {SETTINGS_KEY: MANUAL, TOKEN_KEY: valid_token(), CATALOG_KEY: local})
                check(wait_py(pg, lambda: len(d.kinds('cover-download')) == 1), 'the first download failed')
                d.cover_status = 200
                pg.click('#btn-sync-status')
                check(wait_py(pg, lambda: len(d.held) == 1), "the sync's metadata request held")
                pg.click('.media-card[data-item-id="l0"]')
                wait_js(pg, "document.getElementById('media-modal').open")
                check(pg.evaluate(preview) is None, 'the editor shows "Kein Cover"')
                if picks_photo:
                    pg.set_input_files('#media-photo-input', files=[{'name': 'cover.png', 'mimeType': 'image/png', 'buffer': tiny_png()}])
                    wait_js(pg, "document.getElementById('media-ai-status').textContent.startsWith('Foto bereit')")
                d.release()  # a no-op sync; its retry downloads the photo
                check(wait_shown(pg, 'l0', 'drive-v1'), f'the card gets the photo ({shown_cover(pg, "l0")})')
                if picks_photo:
                    quiet(pg)
                    check(pg.evaluate(preview) == 'picked photo', f'a photo picked in the editor stays ({pg.evaluate(preview)})')
                else:
                    check(wait_py(pg, lambda: pg.evaluate(preview) == 'drive-v1'), f'the preview gets it too ({pg.evaluate(preview)})')
                    check(pg.evaluate("!document.getElementById('btn-remove-cover').hidden"), 'and the photo can be removed')

        with scenario('140. a photo that cannot be processed changes nothing: the Drive photo stays'):
            no_blob = "HTMLCanvasElement.prototype.toBlob = function (callback) { callback(null); };"
            local = cover_catalog(U0, [own_photo(0, 'l', 'cov-l0', CV1), item(1, 'l')])
            d = FakeDrive(remote=local, modified=M0, covers={'cov-l0': photo('drive-v1')})
            ctx, pg = open_page(b, d, {SETTINGS_KEY: MANUAL, TOKEN_KEY: valid_token(), CATALOG_KEY: local}, init=no_blob)
            check(wait_shown(pg, 'l0', 'drive-v1'), 'the Drive photo is shown')
            pg.click('.media-card[data-item-id="l0"]')
            wait_js(pg, "document.getElementById('media-modal').open")
            pg.set_input_files('#media-photo-input', files=[{'name': 'cover.png', 'mimeType': 'image/png', 'buffer': tiny_png()}])
            check(wait_js(pg, "document.getElementById('media-ai-status').textContent === "
                              "'Foto konnte nicht verarbeitet werden. Bitte ein anderes Bild wählen.'"),
                  'German error in the editor')
            check(pg.evaluate("!document.querySelector('#media-cover-preview img')?.getAttribute('src').startsWith('data:')"),
                  'the preview keeps the Drive photo')
            pg.fill('#field-notes', 'after a failed photo')
            pg.click('#btn-save-media')
            wait_js(pg, "!document.getElementById('media-modal').open")
            it = local_item(pg, 'l0') or {}
            check((it.get('coverDriveFileId'), it.get('hasLocalCover'), it.get('coverUpdatedAt'), it.get('notes')) ==
                  ('cov-l0', True, CV1, 'after a failed photo'), f'cover unchanged, notes saved ({it})')
            check(not d.kinds('cover') and not d.kinds('cover-delete'), f'no photo upload or delete ({d.log})')

        with scenario('141. an older cached copy never replaces a newer shown one whose cache write failed (Q36)'):
            local = cover_catalog(U0, [own_photo(0, 'l', 'cov-l0', CV1), item(1, 'l')])
            d = FakeDrive(remote=local, modified=M0, covers={'cov-l0': photo('v1-jpeg')})
            ctx, pg = open_page(b, d, {SETTINGS_KEY: MANUAL, TOKEN_KEY: valid_token(), CATALOG_KEY: local},
                                covers={'l0': ('v1-jpeg', CV1)}, init=FAILING_CACHE_PUT)
            check(wait_shown(pg, 'l0', 'v1-jpeg'), 'V1 shown from the cache')
            pg.evaluate("() => { window.__failCachePut = true; }")
            d.push_from_other_device(cover_catalog(U1, [own_photo(0, 'l', 'cov-l0', CV2, notes='x'), item(1, 'l')]), M1)
            d.covers['cov-l0'] = photo('v2-jpeg')
            pg.click('#btn-sync-status')
            check(wait_toast(pg, pull_toast(2)), f'V2 pulled ({toasts(pg)})')
            check(wait_shown(pg, 'l0', 'v2-jpeg'), f'V2 downloaded and shown from memory ({shown_cover(pg, "l0")})')
            check(cached_cover(pg, 'l0') == {'text': 'v1-jpeg', 'version': CV1}, f'the cache still holds V1 ({cached_cover(pg, "l0")})')
            d.push_from_other_device(cover_catalog(U3, [own_photo(0, 'l', 'cov-l0', U3, notes='y'), item(1, 'l')]), M2)
            d.covers['cov-l0'] = photo('v3-jpeg')
            d.cover_status = 503  # V3 cannot be downloaded yet
            pg.click('#btn-sync-status')
            check(wait_py(pg, lambda: (local_item(pg, 'l0') or {}).get('coverUpdatedAt') == U3), 'V3 pulled')
            check(wait_py(pg, lambda: len(d.kinds('cover-download')) >= 2), 'V3 download tried')
            quiet(pg)
            check(shown_cover(pg, 'l0') == 'v2-jpeg', f'V2 stays visible, not the older V1 from the cache ({shown_cover(pg, "l0")})')
            pg.fill('#search-input', 'L')
            pg.fill('#search-input', '')
            quiet(pg)
            check(shown_cover(pg, 'l0') == 'v2-jpeg', f'also after more renders ({shown_cover(pg, "l0")})')
            d.cover_status = 200
            pg.click('#btn-sync-status')
            check(wait_shown(pg, 'l0', 'v3-jpeg'), f'the next sync replaces it with V3 ({shown_cover(pg, "l0")})')

        with scenario('142. a cache read that started before the editor saved a photo does not replace it'):
            new_photo = 'image without a fixture name'  # the picked PNG, compressed to a JPEG
            # The card's first cache read starts at startup and answers only while the editor saves:
            # V1 is current for the catalog item until the save ends.
            local = cover_catalog(U0, [own_photo(0, 'l', 'cov-l0', CV1), item(1, 'l')])
            d = FakeDrive(remote=local, modified=M0, covers={'cov-l0': photo('v1-jpeg')}, hold={'cover': 1})
            held_from_start = MATCH_GATE + "window.__matchGate = new Promise((r) => { window.__openMatches = r; });"
            ctx, pg = open_page(b, d, {SETTINGS_KEY: MANUAL, TOKEN_KEY: valid_token(), CATALOG_KEY: local},
                                covers={'l0': ('v1-jpeg', CV1)}, init=FAILING_CACHE_PUT + held_from_start)
            check(wait_py(pg, lambda: pg.evaluate('window.__heldMatches') > 0), "the card's read of V1 is held")
            pg.evaluate(STOP_HOLDING_MATCHES)
            # The new photo is neither stored here (put fails) nor on Drive (503): it lives in memory only.
            pg.evaluate("() => { window.__failCachePut = true; }")
            d.cover_upload_errors.append(503)
            set_photo_and_save(pg, 'l0')
            check(wait_py(pg, lambda: len(d.held) == 1), "the editor's photo upload is held (save in progress)")
            pg.evaluate(OPEN_MATCHES)  # the card's read answers with V1 while the save runs
            check(wait_shown(pg, 'l0', new_photo), f'the late read does not bring V1 back ({shown_cover(pg, "l0")})')
            d.release()
            wait_js(pg, "!document.getElementById('media-modal').open")
            check(wait_toast(pg, SESSION_ONLY), f'session-only photo ({toasts(pg)})')
            check(wait_shown(pg, 'l0', new_photo), f'after the save the card shows the new photo ({shown_cover(pg, "l0")})')
            pg.click('.media-card[data-item-id="l0"]')
            wait_js(pg, "document.getElementById('media-modal').open")
            preview = """async () => {
              const img = document.querySelector('#media-cover-preview img');
              if (!img) return null;
              if (!(await img.decode().then(() => true, () => false))) return 'broken image';
              const name = """ + FIXTURE_NAME_JS + """;
              return name(await (await fetch(img.getAttribute('src'))).text());
            }"""
            check(wait_py(pg, lambda: pg.evaluate(preview) == new_photo), f'and so does the editor ({pg.evaluate(preview)})')

        with scenario('143. automatic reconnect (#30): a local edit and a pending upload stamp survive the trip; the edit is pushed'):
            # This device uploaded U2, the answer was lost (U2 pending, Drive holds it as M1), then
            # edited again; the token expired. The next opening reconnects by redirect, and the sync
            # adopts its own upload and pushes the newer edit without a dialog.
            newer = catalog('2026-12-06T08:00:00.000Z', 3, 'l')
            d = FakeDrive(remote=catalog(U2, 2, 'l'), modified=M1)
            armed = {**BASELINE, 'pendingPushStamps': [U2], 'driveAutoReconnect': ARMED_MARKER}
            g = GoogleGrant()
            ctx, pg = open_page(b, d, {SETTINGS_KEY: armed, TOKEN_KEY: EXPIRED, CATALOG_KEY: newer}, google=g)
            check(wait_py(pg, lambda: len(g.trips) == 1), f'one trip ({len(g.trips)})')
            pg.wait_for_url(lambda u: u.split('#')[0] == f'{base}/')
            pg.wait_for_load_state('load')
            check(wait_py(pg, lambda: len(d.uploaded) == 1), f'the newer catalog is uploaded ({len(d.uploaded)})')
            wait_idle(pg)
            check(not conflict_open(pg), 'no conflict dialog')
            check(d.remote.get('updatedAt') == newer['updatedAt'], f'Drive holds the newer edit ({d.remote.get("updatedAt")})')
            check(len(d.remote.get('items', [])) == 3 and cards(pg) == 3, 'the local edit is kept, nothing pulled')
            check(baseline(pg) == (d.modified, newer['updatedAt']), f'baseline recorded ({baseline(pg)})')
            check(setting(pg, 'pendingPushStamps') == [], f'the stamp was settled by the adopt ({setting(pg, "pendingPushStamps")})')
            check(label(pg) == 'Synchronisiert', f'badge ({label(pg)})')
            check(d.kinds('download') and not d.failed, 'Drive catalog read once the token was back')

        with scenario('144. automatic reconnect (#30): a photo that lives only in memory blocks the trip; a tap reconnect uploads it'):
            local = catalog(U0, 2, 'l')
            d = FakeDrive(remote=local, modified=M0)
            g = GoogleGrant()
            ctx, pg = open_page(b, d, {SETTINGS_KEY: {**BASELINE, 'driveAutoReconnect': ARMED_MARKER}, TOKEN_KEY: EXPIRED,
                                       CATALOG_KEY: local}, google=g, init=NO_CACHE_API + START_OFFLINE)
            check(wait_label(pg, 'Neu verbinden') and g.probes == 0, f'offline at startup: no trip ({label(pg)})')
            set_photo_and_save(pg, 'l0')
            wait_js(pg, "!document.getElementById('media-modal').open")
            check(wait_toast(pg, SESSION_ONLY), f'the photo lives only in memory ({toasts(pg)})')
            pg.evaluate('window.__online = true')
            shown = pg.evaluate("""() => { document.dispatchEvent(new Event('visibilitychange'));
              return document.getElementById('sync-status-label').textContent; }""")
            check(shown == 'Neu verbinden' and g.probes == 0 and g.trips == [], f'online again: still no trip ({shown})')
            pg.click('#btn-sync-status')  # a tap reconnects by popup and syncs
            check(wait_py(pg, lambda: len(d.cover_ok_bodies) == 1 and len(d.uploaded) == 1),
                  f'the photo and the catalog are uploaded ({len(d.cover_ok_bodies)}, {len(d.uploaded)})')
            wait_idle(pg)
            check((pushed_item(d, 'l0') or {}).get('coverDriveFileId') == d.cover_ids.get('l0', 'no upload'), 'pushed with its Drive ID')
            check(g.trips == [] and label(pg) == 'Synchronisiert', f'no trip, synced ({label(pg)})')

        with scenario('145. automatic reconnect (#30): a catalog that could not be stored blocks the trip until a save succeeds'):
            local = catalog(U0, 2, 'l')
            d = FakeDrive(remote=local, modified=M0)
            g = GoogleGrant()
            ctx, pg = open_page(b, d, {SETTINGS_KEY: {**BASELINE, 'driveAutoReconnect': ARMED_MARKER}, TOKEN_KEY: EXPIRED,
                                       CATALOG_KEY: local}, google=g, init=FAIL_CATALOG_WRITES + START_OFFLINE)
            check(wait_label(pg, 'Neu verbinden') and g.probes == 0, f'offline at startup: no trip ({label(pg)})')
            pg.evaluate('window.__failCatalogWrites = 1')
            stored = local_stamp(pg)
            pg.click('#btn-open-settings')  # a JSON import whose save fails: it lives only in memory
            pg.set_input_files('#import-json-input', files=[{
                'name': 'backup.json', 'mimeType': 'application/json',
                'buffer': json.dumps(catalog(U1, 3, 'i')).encode('utf-8')}])
            check(wait_py(pg, lambda: pg.evaluate('window.__failCatalogWrites') == 0), 'the catalog save failed')
            pg.evaluate("document.getElementById('settings-modal').close()")
            wait_js(pg, "!document.getElementById('settings-modal').open")
            check(local_stamp(pg) == stored, 'the imported catalog lives only in memory')
            pg.evaluate('window.__online = true')
            shown = pg.evaluate("""() => { document.dispatchEvent(new Event('visibilitychange'));
              return document.getElementById('sync-status-label').textContent; }""")
            check(shown == 'Neu verbinden' and g.probes == 0 and g.trips == [], f'online again: no trip ({shown})')
            import_catalog(pg, catalog(U1, 3, 'i'))  # the same import again: this save succeeds
            shown = pg.evaluate("""() => { document.dispatchEvent(new Event('visibilitychange'));
              return document.getElementById('sync-status-label').textContent; }""")
            check(shown == 'Verbinde…', f'now the trip starts ({shown})')
            check(wait_py(pg, lambda: len(g.trips) == 1), f'one trip ({len(g.trips)})')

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
