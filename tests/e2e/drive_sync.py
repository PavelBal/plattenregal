# E2E test for the three-way Google Drive sync (issue #2).
# Usage: python3 -I tests/e2e/drive_sync.py <repoRoot>
# Serves <repoRoot> on a free local port and runs headless Chrome with all external hosts
# blocked. Google Identity Services is replaced by a mock (add_init_script) and Drive by an
# in-memory fake (page.route) that stores catalog.json and its modifiedTime, so "another
# device" is simulated by changing the fake between page loads. All tokens and IDs are fake.
# Prints "E2E PASS" and exits 0 on success.
import sys, os, json, threading, http.server, functools, socketserver, time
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
CHROME = '/usr/bin/google-chrome'

TOKEN_KEY = 'plattenregal_gdrive_token'
SETTINGS_KEY = 'plattenregal_settings_v1'
CATALOG_KEY = 'plattenregal_catalog_v2'
HINT = 'user@example.com'

M0 = '2026-12-01T10:00:00.000Z'  # remote modifiedTime at the last sync
M1 = '2026-12-03T10:00:00.000Z'  # remote modifiedTime after another device pushed
U0 = '2026-12-01T09:59:00.000Z'  # local updatedAt at the last sync
U1 = '2026-12-03T09:59:00.000Z'  # updatedAt of the catalog another device pushed
U2 = '2026-12-04T08:00:00.000Z'  # local updatedAt after a local edit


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
  // Date.now offset for the resume throttle: window.__nowOffset (ms) is added to every reading.
  const realNow = Date.now.bind(Date);
  window.__nowOffset = 0;
  Date.now = () => realNow() + window.__nowOffset;
})();
"""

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
    """In-memory Drive with one folder pair and at most one catalog.json."""

    def __init__(self, remote=None, modified=M0, trashed=False, upload_status=200):
        self.remote = remote          # catalog dict or None (no file)
        self.modified = modified
        self.trashed = trashed
        self.file_id = 'file-1' if remote is not None else None
        self.upload_status = upload_status
        self.log = []                 # (kind, method, url)
        self.counter = 0

    def _bump(self):
        self.counter += 1
        self.modified = f'2026-12-10T10:00:{self.counter:02d}.000Z'

    def handle(self, route):
        req = route.request
        cors = {'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': '*',
                'Access-Control-Allow-Methods': 'GET, POST, PATCH, DELETE, OPTIONS'}
        if req.method == 'OPTIONS':
            return route.fulfill(status=204, headers=cors)
        u = urlparse(req.url)
        qs = parse_qs(u.query)
        body = req.post_data or ''

        def reply(payload, status=200, kind='other'):
            self.log.append((kind, req.method, req.url))
            route.fulfill(status=status, headers={**cors, 'Content-Type': 'application/json'}, body=json.dumps(payload))

        live = self.remote is not None and not self.trashed
        if u.path == '/drive/v3/about':
            return reply({'user': {'emailAddress': HINT}}, kind='about')
        if u.path == '/drive/v3/files' and req.method == 'GET':
            q = qs.get('q', [''])[0]
            if 'google-apps.folder' in q:
                fid = 'covers-1' if "'folder-1' in parents" in q else 'folder-1'
                return reply({'files': [{'id': fid, 'name': 'x', 'modifiedTime': M0}]}, kind='list')
            files = [{'id': self.file_id, 'name': 'catalog.json', 'modifiedTime': self.modified}] if live else []
            return reply({'files': files}, kind='list')
        if u.path == '/drive/v3/files' and req.method == 'POST':
            return reply({'id': 'folder-new', 'name': 'x'}, kind='folder-create')
        if u.path.startswith('/drive/v3/files/'):
            fid = u.path.rsplit('/', 1)[1]
            if self.remote is None or fid != self.file_id:
                return reply({'error': {'code': 404}}, 404, kind='meta')
            if qs.get('alt') == ['media']:
                return reply(self.remote, kind='download')
            return reply({'id': fid, 'name': 'catalog.json', 'modifiedTime': self.modified, 'trashed': self.trashed}, kind='meta')
        if u.path.startswith('/upload/drive/v3/files'):
            if self.upload_status != 200:
                return reply({'error': {'code': self.upload_status}}, self.upload_status, kind='upload')
            part = next(p for p in body.split('\r\n\r\n') if '"schemaVersion"' in p)
            self.remote = json.loads(part[:part.rindex('}') + 1])
            if req.method == 'POST':
                self.file_id = f'file-{self.counter + 2}'
                self.trashed = False
            self._bump()
            return reply({'id': self.file_id, 'modifiedTime': self.modified}, kind='upload')
        return reply({'error': 'unexpected'}, 404)

    def kinds(self, kind):
        return [(m, url) for k, m, url in self.log if k == kind]


def valid_token(seconds=3600):
    return {'accessToken': 'tok-valid', 'expiresAt': int(time.time() * 1000) + seconds * 1000}


EXPIRED = {'accessToken': 'tok-old', 'expiresAt': 0}


def open_page(browser, drive, local, settle=True):
    ctx = browser.new_context(service_workers='block')
    ctx.set_default_timeout(5000)
    pg = ctx.new_page()
    pg.on('pageerror', lambda e: errors.append(f'pageerror: {e}'))
    pg.on('dialog', lambda d: d.accept())  # window.confirm in "Lokalen Katalog leeren"

    def router(route):
        url = route.request.url
        if url.startswith(base):
            return route.continue_()
        if url.startswith('https://www.googleapis.com/'):
            return drive.handle(route)
        return route.abort()

    pg.route('**/*', router)
    pg.add_init_script(seed_script(local))
    pg.add_init_script(GIS_MOCK)
    pg.goto(f'{base}/index.html', wait_until='load')
    pg.wait_for_function("document.getElementById('sync-status-label').textContent !== ''")
    if settle:
        settle_sync(pg)
    return ctx, pg


def label(pg):
    return pg.evaluate("document.getElementById('sync-status-label').textContent")


def settle_sync(pg, timeout=5000):
    """Waits until the badge leaves the busy states."""
    pg.wait_for_timeout(150)
    try:
        pg.wait_for_function(
            "!['Prüfe Drive…', 'Synchronisiere…'].includes(document.getElementById('sync-status-label').textContent)",
            timeout=timeout)
    except Exception:
        pass  # asserted by the caller
    pg.wait_for_timeout(150)


def ls(pg, key):
    raw = pg.evaluate(f'localStorage.getItem({json.dumps(key)})')
    return json.loads(raw) if raw else None


def baseline(pg):
    s = ls(pg, SETTINGS_KEY) or {}
    return (s.get('lastRemoteModifiedTime'), s.get('lastSyncedLocalUpdatedAt'))


def conflict_open(pg):
    return pg.evaluate("document.getElementById('conflict-modal').open")


def toasts(pg):
    return pg.locator('.toast').all_text_contents()


def cards(pg):
    return pg.locator('.media-card').count()


def resume(pg):
    pg.evaluate("document.dispatchEvent(new Event('visibilitychange'))")


def edit_locally(pg):
    """Selecting another sorting persists the catalog (new updatedAt) and schedules an auto-push."""
    pg.click('.sort-pill:not(.active)')


def wait_for(pg, js, timeout=5000):
    try:
        pg.wait_for_function(js, timeout=timeout)
    except Exception:
        pass  # asserted by the caller


try:
    with sync_playwright() as p:
        launch = {'args': ['--no-proxy-server']}
        if os.path.exists(CHROME):
            launch['executable_path'] = CHROME
        b = p.chromium.launch(**launch)

        print('1. no local edits, Drive newer: pull at startup without a dialog')
        d = FakeDrive(remote=REMOTE_OTHER, modified=M1)
        ctx, pg = open_page(b, d, {SETTINGS_KEY: BASELINE, TOKEN_KEY: valid_token(), CATALOG_KEY: LOCAL_SYNCED})
        check(not conflict_open(pg), 'no conflict dialog')
        check(cards(pg) == 3, f'remote catalog shown ({cards(pg)} cards)')
        check((ls(pg, CATALOG_KEY) or {}).get('updatedAt') == U1, 'local updatedAt equals remote')
        check('Katalog von Google Drive aktualisiert (3 Medien).' in toasts(pg), f'pull toast ({toasts(pg)})')
        check(baseline(pg) == (M1, U1), f'baseline after pull ({baseline(pg)})')
        check(not d.kinds('upload'), 'nothing uploaded')
        check(label(pg) == 'Synchronisiert', f'badge ({label(pg)})')
        ctx.close()

        print('2. local edits, Drive unchanged: push at startup without a dialog')
        d = FakeDrive(remote=catalog(U0, 1, 'l'), modified=M0)
        ctx, pg = open_page(b, d, {SETTINGS_KEY: BASELINE, TOKEN_KEY: valid_token(), CATALOG_KEY: LOCAL_EDITED})
        check(not conflict_open(pg), 'no conflict dialog')
        check(not d.kinds('download'), 'no catalog download')
        check([m for m, _ in d.kinds('upload')] == ['PATCH'], f'one PATCH upload ({d.kinds("upload")})')
        check(d.remote.get('updatedAt') == U2 and len(d.remote.get('items', [])) == 2, 'Drive holds the local catalog')
        check(baseline(pg) == (d.modified, U2), f'baseline after push ({baseline(pg)})')
        check(label(pg) == 'Synchronisiert', f'badge ({label(pg)})')
        uploaded = json.dumps(d.remote)
        check('lastSyncedLocalUpdatedAt' not in uploaded and 'lastRemoteModifiedTime' not in uploaded,
              'baseline fields not in catalog.json')
        check(set(d.remote) <= {'schemaVersion', 'updatedAt', 'revision', 'items', 'shelf', 'sortings', 'activeSortingId'},
              f'catalog.json keys unchanged ({sorted(d.remote)})')
        print('2b. a later local edit is auto-pushed')
        n_up = len(d.kinds('upload'))
        edit_locally(pg)
        pg.wait_for_timeout(1600)
        settle_sync(pg)
        check(len(d.kinds('upload')) == n_up + 1, f'edit pushed ({d.kinds("upload")})')
        check(not conflict_open(pg), 'no conflict dialog after the edit')
        local_u = (ls(pg, CATALOG_KEY) or {}).get('updatedAt')
        check(baseline(pg) == (d.modified, local_u), f'baseline follows the push ({baseline(pg)})')
        ctx.close()

        print('3. both changed: conflict dialog, no upload; "Drive-Version übernehmen" sets the baseline')
        d = FakeDrive(remote=REMOTE_OTHER, modified=M1)
        ctx, pg = open_page(b, d, {SETTINGS_KEY: BASELINE, TOKEN_KEY: valid_token(), CATALOG_KEY: LOCAL_EDITED})
        check(conflict_open(pg) is True, 'conflict dialog open')
        check(not d.kinds('upload'), 'nothing uploaded before the choice')
        check(baseline(pg) == (M0, U0), f'baseline unchanged while undecided ({baseline(pg)})')
        pg.click('#btn-conflict-remote')
        pg.wait_for_timeout(200)
        check(not conflict_open(pg), 'dialog closed')
        check(cards(pg) == 3, 'remote version shown')
        check(baseline(pg) == (M1, U1), f'baseline after taking the Drive version ({baseline(pg)})')
        check(not d.kinds('upload'), 'still nothing uploaded')
        ctx.close()

        print('4. conflict closed with Escape: a later auto-push reopens it and never overwrites')
        d = FakeDrive(remote=REMOTE_OTHER, modified=M1)
        ctx, pg = open_page(b, d, {SETTINGS_KEY: {**BASE_SETTINGS, 'lastRemoteModifiedTime': M0},
                                   TOKEN_KEY: EXPIRED, CATALOG_KEY: LOCAL_EDITED})
        check(not d.log, 'no Drive request at startup with an expired token')
        pg.click('#btn-sync-status')  # reconnect, then sync
        wait_for(pg, "document.getElementById('conflict-modal').open")
        check(conflict_open(pg) is True, 'conflict dialog open after reconnect')
        check(baseline(pg) == (M0, None), f'opening the dialog sets no baseline ({baseline(pg)})')
        pg.keyboard.press('Escape')
        pg.wait_for_timeout(200)
        check(not conflict_open(pg), 'dialog closed with Escape')
        check(baseline(pg) == (M0, None), f'closing sets no baseline ({baseline(pg)})')
        edit_locally(pg)
        wait_for(pg, "document.getElementById('conflict-modal').open")
        settle_sync(pg)
        check(not d.kinds('upload'), f'remote catalog not overwritten ({d.kinds("upload")})')
        check(conflict_open(pg) is True, 'conflict dialog open again')
        check(d.remote.get('updatedAt') == U1, 'Drive still holds the other device\'s catalog')
        print('4b. "Lokale Version hochladen" pushes and sets the baseline')
        pg.click('#btn-conflict-local')
        wait_for(pg, "document.getElementById('sync-status-label').textContent === 'Synchronisiert'")
        local_u = (ls(pg, CATALOG_KEY) or {}).get('updatedAt')
        check(len(d.kinds('upload')) == 1 and d.remote.get('updatedAt') == local_u, 'local version uploaded')
        check(baseline(pg) == (d.modified, local_u), f'baseline after uploading ({baseline(pg)})')
        ctx.close()

        print('5. neither changed: metadata only')
        d = FakeDrive(remote=catalog(U0, 1, 'l'), modified=M0)
        ctx, pg = open_page(b, d, {SETTINGS_KEY: BASELINE, TOKEN_KEY: valid_token(), CATALOG_KEY: LOCAL_SYNCED})
        check(len(d.kinds('meta')) >= 1, f'metadata requested ({d.log})')
        check(not d.kinds('download'), 'no catalog download')
        check(not d.kinds('upload'), 'no upload')
        check(not conflict_open(pg), 'no conflict dialog')
        check(label(pg) == 'Synchronisiert', f'badge ({label(pg)})')
        check(baseline(pg) == (M0, U0), 'baseline unchanged')
        ctx.close()

        print('6. no baseline, equal updatedAt: adopt the baseline without transfer')
        d = FakeDrive(remote=catalog(U0, 1, 'l'), modified=M0)
        ctx, pg = open_page(b, d, {SETTINGS_KEY: {**BASE_SETTINGS, 'lastRemoteModifiedTime': M0},
                                   TOKEN_KEY: valid_token(), CATALOG_KEY: LOCAL_SYNCED})
        check(not d.kinds('upload') and not conflict_open(pg), 'no upload, no dialog')
        check(baseline(pg) == (M0, U0), f'baseline adopted ({baseline(pg)})')
        ctx.close()

        print('7. cleared local catalog never auto-overwrites a non-empty Drive catalog')
        d = FakeDrive(remote=catalog(U0, 1, 'l'), modified=M0)
        ctx, pg = open_page(b, d, {SETTINGS_KEY: BASELINE, TOKEN_KEY: valid_token(), CATALOG_KEY: LOCAL_SYNCED})
        check(label(pg) == 'Synchronisiert', f'synced at startup ({label(pg)})')
        pg.click('#btn-open-settings')
        pg.click('#btn-clear-local')  # confirm() is accepted; the settings dialog closes itself
        pg.wait_for_timeout(100)
        check(cards(pg) == 0, 'local catalog cleared')
        pg.evaluate('window.__nowOffset = 61000')
        resume(pg)
        wait_for(pg, "document.getElementById('conflict-modal').open")
        settle_sync(pg)
        check(not d.kinds('upload'), f'nothing uploaded ({d.kinds("upload")})')
        check(conflict_open(pg) is True, 'conflict dialog instead of a push')
        check(len(d.remote.get('items', [])) == 1, 'Drive catalog intact')
        ctx.close()
        print('7b. empty local catalog, unchanged since the last sync, Drive newer: pull')
        d = FakeDrive(remote=REMOTE_OTHER, modified=M1)
        ctx, pg = open_page(b, d, {SETTINGS_KEY: BASELINE, TOKEN_KEY: valid_token(), CATALOG_KEY: catalog(U0, 0, 'l')})
        check(cards(pg) == 3 and not conflict_open(pg) and not d.kinds('upload'), 'pulled without a dialog')
        ctx.close()

        print('8. auto-sync off: no automatic sync at startup or resume')
        d = FakeDrive(remote=REMOTE_OTHER, modified=M1)
        ctx, pg = open_page(b, d, {SETTINGS_KEY: {**BASELINE, 'autoSync': False}, TOKEN_KEY: valid_token(),
                                   CATALOG_KEY: LOCAL_SYNCED})
        pg.evaluate('window.__nowOffset = 120000')
        resume(pg)
        pg.wait_for_timeout(400)
        check(not d.log, f'no Drive request ({d.log})')
        check(cards(pg) == 1, 'local catalog kept')
        ctx.close()

        print('9. startup with an expired token: no Drive request')
        d = FakeDrive(remote=REMOTE_OTHER, modified=M1)
        ctx, pg = open_page(b, d, {SETTINGS_KEY: BASELINE, TOKEN_KEY: EXPIRED, CATALOG_KEY: LOCAL_SYNCED})
        pg.wait_for_timeout(300)
        check(not d.log, f'no Drive request ({d.log})')
        check(label(pg) == 'Neu verbinden', f'badge ({label(pg)})')
        ctx.close()

        print('10. resume: at most once per minute, never while a dialog is open')
        d = FakeDrive(remote=catalog(U0, 1, 'l'), modified=M0)
        ctx, pg = open_page(b, d, {SETTINGS_KEY: BASELINE, TOKEN_KEY: valid_token(), CATALOG_KEY: LOCAL_SYNCED})
        n0 = len(d.log)
        check(n0 >= 1, 'startup sync ran')
        resume(pg)
        pg.wait_for_timeout(300)
        check(len(d.log) == n0, f'resume within a minute: no request ({d.log[n0:]})')
        pg.evaluate('window.__nowOffset = 61000')
        # Another device pushes meanwhile; an open dialog must not be replaced under the user.
        d.remote, d.modified = REMOTE_OTHER, M1
        pg.click('#btn-add-media')
        resume(pg)
        pg.wait_for_timeout(300)
        check(len(d.log) == n0, f'resume with an open dialog: no request ({d.log[n0:]})')
        pg.keyboard.press('Escape')
        pg.wait_for_timeout(100)
        check(not pg.evaluate("Boolean(document.querySelector('dialog[open]'))"), 'dialog closed')
        resume(pg)
        settle_sync(pg)
        check(len(d.kinds('meta')) > 1 and len(d.kinds('download')) == 1, f'resume after a minute syncs ({d.log[n0:]})')
        check(cards(pg) == 3, 'other device\'s catalog pulled on resume')
        check('Katalog von Google Drive aktualisiert (3 Medien).' in toasts(pg), f'pull toast ({toasts(pg)})')
        n1 = len(d.log)
        resume(pg)
        pg.wait_for_timeout(300)
        check(len(d.log) == n1, 'second resume within a minute: no request')
        ctx.close()

        print('11. a trashed catalog.json is treated like a missing file')
        d = FakeDrive(remote=catalog(U0, 1, 'l'), modified=M0, trashed=True)
        ctx, pg = open_page(b, d, {SETTINGS_KEY: BASELINE, TOKEN_KEY: valid_token(), CATALOG_KEY: LOCAL_SYNCED})
        ups = d.kinds('upload')
        check([m for m, _ in ups] == ['POST'], f'new file created ({ups})')
        check(not any('file-1' in u for _, u in ups), 'trashed file not patched')
        s = ls(pg, SETTINGS_KEY)
        check(s.get('driveFileId') == d.file_id and s.get('driveFileId') != 'file-1', f'new file ID stored ({s.get("driveFileId")})')
        check(baseline(pg) == (d.modified, U0), f'baseline after creating ({baseline(pg)})')
        ctx.close()

        print('12. a 401 during the push step ends with "Neu verbinden" and no success')
        d = FakeDrive(remote=catalog(U0, 1, 'l'), modified=M0, upload_status=401)
        ctx, pg = open_page(b, d, {SETTINGS_KEY: BASELINE, TOKEN_KEY: valid_token(), CATALOG_KEY: LOCAL_EDITED})
        check(len(d.kinds('upload')) == 1, 'push attempted')
        check(label(pg) == 'Neu verbinden', f'badge ({label(pg)})')
        check(not any('gespeichert' in t or 'aktualisiert' in t or 'angelegt' in t for t in toasts(pg)),
              f'no success toast ({toasts(pg)})')
        check(baseline(pg) == (M0, U0), f'baseline unchanged ({baseline(pg)})')
        check(ls(pg, TOKEN_KEY) is None, 'token cleared')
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
