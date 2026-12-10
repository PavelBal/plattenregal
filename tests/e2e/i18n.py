# E2E baseline of every visible text (issue #24): walks the empty state, the demo collection in
# grid and list view, every grouping, the filters, every dialog, the help guides, the exports and
# the Drive states and dialogs, and compares what the user sees (visible text, placeholder,
# title, aria-label, alt, field values), toasts, badge labels, confirm/prompt texts, the exported
# files and the stored catalog with tests/e2e/i18n_baseline.de.json.
# Usage: python3 -I tests/e2e/i18n.py <repoRoot> [--write-baseline]
# Serves <repoRoot> on a free local port and runs headless Chrome with all external hosts
# blocked. Google Identity Services is replaced by a mock (add_init_script); the Drive REST
# endpoints, the Gemini API and the iTunes search are faked (page.route). The clock is fixed, so
# every date is the same on each run. Demo data and fake keys, tokens, IDs and emails only.
# Prints "E2E PASS" and exits 0 on success.
import sys, os, re, json, struct, zlib, difflib, threading, http.server, functools, socketserver
from urllib.parse import urlparse, parse_qs, unquote
from playwright.sync_api import sync_playwright

root = sys.argv[1]
WRITE = '--write-baseline' in sys.argv[2:]
BASELINE = os.path.join(root, 'tests', 'e2e', 'i18n_baseline.de.json')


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
CLIENT_ID = 'test-client.example'
GEMINI_KEY = 'test-gemini-key'
NOW = '2026-12-01T09:30:00.000Z'  # the fixed clock
NOW_MS = 1796117400000  # NOW in ms since the epoch
M0, M1, M2 = '2026-11-20T08:00:00.000Z', '2026-11-28T16:45:00.000Z', '2026-12-01T09:30:05.000Z'
L0, L1 = '2026-11-20T07:59:00.000Z', '2026-11-30T19:15:00.000Z'


def item(i, artist, title, fmt='Vinyl', year=2000, genre='Rock'):
    return {'id': f'i{i}', 'artist': artist, 'title': title, 'format': fmt, 'year': year, 'genre': genre,
            'addedAt': '2026-11-01T10:00:00.000Z', 'updatedAt': '2026-11-01T10:00:00.000Z'}


def catalog(items, updated):
    return {'schemaVersion': 4, 'updatedAt': updated, 'revision': 2, 'items': items,
            'shelf': {'sections': [{'id': 'sec-1', 'name': 'Fach 1 – Vinyl', 'itemIds': [i['id'] for i in items]}]}}


LOCAL_TWO = catalog([item(1, 'Local Artist', 'Local One'), item(2, 'Local Artist', 'Local Two', 'CD')], L1)
LOCAL_SYNCED = {**LOCAL_TWO, 'updatedAt': L0}
LOCAL_EMPTY = catalog([], L1)
REMOTE_THREE = catalog([item(7, 'Remote Artist', 'Remote One'), item(8, 'Remote Artist', 'Remote Two', 'Kassette'),
                        item(9, 'Remote Artist', 'Remote Three', 'CD')], '2026-11-28T16:44:00.000Z')
REMOTE_ONE = catalog([item(7, 'Remote Artist', 'Remote One')], '2026-11-28T16:44:00.000Z')

CONNECTED = {'googleClientId': CLIENT_ID, 'autoSync': False, 'driveAccountHint': HINT}
LINKED = {**CONNECTED, 'driveFileId': 'file-1', 'driveFolderId': 'folder-1', 'driveCoversFolderId': 'covers-1'}
VALID_TOKEN = {'accessToken': 'tok-valid', 'expiresAt': NOW_MS + 3600 * 1000}
EXPIRED = {'accessToken': 'tok-old', 'expiresAt': 0}

GIS_MOCK = """
(() => {
  window.google = { accounts: { oauth2: {
    initTokenClient(config) {
      return { requestAccessToken() {
        const mode = window.__gisMode || 'ok';
        if (mode === 'ok') setTimeout(() => config.callback({ access_token: 'tok-new', expires_in: '3599' }), 0);
        if (mode === 'cancel') setTimeout(() => config.error_callback({ type: 'popup_closed' }), 0);
      } };
    },
    revoke(token, done) { if (done) done(); }
  } } };
  try {
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: {
      writeText(text) { window.__clip = text; return Promise.resolve(); } } });
  } catch (e) { /* ignore */ }
})();
"""

# Records every toast (type and text) and every badge label as they appear.
RECORDER = """
(() => {
  window.__rec = { toasts: [], badges: [] };
  let lastBadge = null;
  new MutationObserver((records) => {
    for (const r of records) {
      for (const n of r.addedNodes) {
        if (n.nodeType === 1 && n.classList.contains('toast')) window.__rec.toasts.push(`${n.className}: ${n.textContent}`);
      }
    }
    const lbl = document.getElementById('sync-status-label');
    if (lbl && lbl.textContent !== lastBadge) {
      lastBadge = lbl.textContent;
      window.__rec.badges.push(lastBadge);
    }
  }).observe(document, { subtree: true, childList: true, characterData: true });
})();
"""

# What the user sees right now: the visible text (toasts are recorded separately, they expire),
# the texts in attributes and the field values of visible elements.
SNAPSHOT = """() => {
  const toasts = document.getElementById('toast-container');
  const display = toasts.style.display;
  toasts.style.display = 'none';
  const text = document.body.innerText;
  const attrs = [];
  for (const el of document.body.querySelectorAll('*')) {
    if (!el.checkVisibility()) continue;
    const tag = el.tagName.toLowerCase();
    for (const a of ['placeholder', 'title', 'aria-label', 'alt']) {
      const v = el.getAttribute(a);
      if (v) attrs.push(`${tag}[${a}] ${v}`);
    }
    if ((tag === 'input' && !['hidden', 'checkbox', 'file'].includes(el.type)) || tag === 'textarea') {
      if (el.value) attrs.push(`${tag}#${el.id}[value] ${el.value}`);
    }
    if (tag === 'select') attrs.push(`select#${el.id}[selected] ${el.selectedOptions[0]?.text ?? ''}`);
    if (tag === 'input' && el.type === 'checkbox') attrs.push(`input#${el.id}[checked] ${el.checked}`);
  }
  toasts.style.display = display;
  return { title: document.title, lang: document.documentElement.lang, text: text.split('\\n').filter((l) => l.trim()), attrs };
}"""

# The whole document, hidden parts included: one line per block of text (inline elements such as
# span, code or a join their text, so wrapping a text in one changes nothing; whitespace runs
# collapse), a marker per top-level block, and every text attribute.
STATIC = """() => {
  const BLOCK = new Set(['ARTICLE', 'BUTTON', 'DATALIST', 'DETAILS', 'DIALOG', 'DIV', 'FORM', 'H1', 'H2', 'H3', 'H4',
    'HEADER', 'LABEL', 'LI', 'MAIN', 'OL', 'OPTION', 'P', 'SECTION', 'SELECT', 'SUMMARY', 'TEXTAREA', 'UL']);
  const out = [document.title, document.documentElement.lang,
    document.querySelector('meta[name="description"]').getAttribute('content')];
  let line = '';
  const flush = () => {
    const text = line.replace(/[ \\t\\r\\n\\f]+/g, ' ').trim();
    if (text) out.push(text);
    line = '';
  };
  const walk = (node) => {
    for (const n of node.childNodes) {
      if (n.nodeType === 3) line += n.textContent;
      if (n.nodeType !== 1 || n.tagName === 'SCRIPT' || n.tagName === 'STYLE') continue;
      const block = BLOCK.has(n.tagName);
      if (block) flush();
      walk(n);
      if (block) flush();
    }
  };
  for (const block of document.body.children) {
    if (block.tagName === 'SCRIPT') continue;
    out.push(`== <${block.tagName.toLowerCase()}${block.id ? '#' + block.id : ''}>`);
    walk(block);
    flush();
  }
  for (const el of document.body.querySelectorAll('*')) {
    for (const a of ['placeholder', 'title', 'aria-label', 'alt', 'href', 'data-prompt']) {
      if (el.hasAttribute(a)) out.push(`${el.tagName.toLowerCase()}[${a}] ${el.getAttribute(a)}`);
    }
    if (el.tagName === 'OPTION') out.push(`option[value] ${el.value}`);
  }
  return out;
}"""


def png():
    """A valid 1x1 PNG."""
    def chunk(kind, data):
        return struct.pack('>I', len(data)) + kind + data + struct.pack('>I', zlib.crc32(kind + data) & 0xffffffff)
    return (b'\x89PNG\r\n\x1a\n' + chunk(b'IHDR', struct.pack('>IIBBBBB', 1, 1, 8, 2, 0, 0, 0))
            + chunk(b'IDAT', zlib.compress(b'\x00\xff\x00\x00')) + chunk(b'IEND', b''))


UUID = re.compile(r'[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}')
KB = re.compile(r'\(\d+ KB\)')


def norm(value):
    """Run-specific parts: the server origin, random IDs and the size of a compressed photo."""
    if isinstance(value, str):
        return KB.sub('(<N> KB)', UUID.sub('<UUID>', value.replace(base, '<ORIGIN>')))
    if isinstance(value, list):
        return [norm(v) for v in value]
    if isinstance(value, dict):
        return {k: norm(v) for k, v in value.items()}
    return value


class FakeDrive:
    """One account's /Plattenregal folder with at most one catalog.json."""

    def __init__(self, remote=None, modified=M1, folders=True):
        self.catalog = remote
        self.modified = modified if remote is not None else None
        self.folders = folders
        self.fail = None  # None | 'abort' | 500
        self.uploads = 0

    def handle(self, route):
        req = route.request
        cors = {'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': '*',
                'Access-Control-Allow-Methods': 'GET, POST, PATCH, DELETE, OPTIONS'}
        if req.method == 'OPTIONS':
            return route.fulfill(status=204, headers=cors)
        if self.fail == 'abort':
            return route.abort()

        def reply(payload, status=200):
            route.fulfill(status=status, headers={**cors, 'Content-Type': 'application/json'}, body=json.dumps(payload))

        if self.fail == 500:
            return reply({'error': {'code': 500, 'message': 'Backend Error'}}, 500)
        url = urlparse(req.url)
        path, query = url.path, parse_qs(url.query)
        if path.endswith('/about'):
            return reply({'user': {'emailAddress': HINT}})
        if path == '/drive/v3/files' and req.method == 'GET':
            q = unquote(query.get('q', [''])[0])
            if "name = 'Plattenregal'" in q:
                return reply({'files': [{'id': 'folder-1', 'name': 'Plattenregal'}] if self.folders else []})
            if "name = 'covers'" in q:
                return reply({'files': [{'id': 'covers-1', 'name': 'covers'}] if self.folders else []})
            if "name = 'catalog.json'" in q:
                files = [{'id': 'file-1', 'name': 'catalog.json', 'modifiedTime': self.modified}] if self.catalog else []
                return reply({'files': files})
            return reply({'files': []})
        if path == '/drive/v3/files' and req.method == 'POST':
            name = json.loads(req.post_data or '{}').get('name')
            self.folders = True
            return reply({'id': 'folder-1' if name == 'Plattenregal' else 'covers-1', 'name': name})
        if path.startswith('/drive/v3/files/'):
            if self.catalog is None:
                return reply({'error': {'code': 404, 'message': 'File not found'}}, 404)
            if query.get('alt') == ['media']:
                return reply(self.catalog)
            return reply({'id': 'file-1', 'name': 'catalog.json', 'modifiedTime': self.modified, 'trashed': False})
        if path.startswith('/upload/drive/v3/files'):
            body = req.post_data or ''
            parts = body.split('\r\n')
            self.catalog = json.loads(parts[parts.index('Content-Type: application/json') + 2])
            self.modified = M2
            self.uploads += 1
            return reply({'id': 'file-1', 'modifiedTime': self.modified})
        return reply({'error': {'code': 400, 'message': 'unexpected'}}, 400)


def gemini(route):
    """Answers by the shape of the request, not by its words."""
    req = route.request
    cors = {'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': '*',
            'Access-Control-Allow-Methods': 'POST, OPTIONS'}
    if req.method == 'OPTIONS':
        return route.fulfill(status=204, headers=cors)
    parts = json.loads(req.post_data)['contents'][0]['parts']
    if any('inlineData' in p for p in parts):
        answer = {'artist': 'Fake Artist', 'title': 'Fake Album', 'format': 'CD', 'year': 1999, 'genre': 'Pop',
                  'subgenres': ['Synth-Pop'], 'label': 'Fake Label', 'catalogNumber': 'FK-1', 'notes': 'Fake Notiz',
                  'confidence': 'hoch'}
    elif len(parts[0]['text']) < 60:
        answer = {'ok': True}
    else:
        ids = [i['id'] for i in json.loads(parts[0]['text'].rsplit('\n', 1)[1])]
        answer = {'name': 'Stimmungsreise', 'description': 'Von ruhig bis laut.',
                  'groups': [{'title': 'Ruhig', 'rationale': 'Für den Abend', 'itemIds': ids[:2]},
                             {'title': 'Laut', 'rationale': '', 'itemIds': ids[2:3]}]}
    text = json.dumps(answer)
    route.fulfill(status=200, headers={**cors, 'Content-Type': 'application/json'},
                  body=json.dumps({'candidates': [{'content': {'parts': [{'text': text}]}}]}))


def itunes(route):
    url = route.request.url
    if '/search' in url:
        body = {'results': [{'artistName': 'Fake Artist', 'collectionName': 'Fake Album', 'releaseDate': '2001-05-01T07:00:00Z',
                             'primaryGenreName': 'Pop', 'artworkUrl100': 'https://itunes.apple.com/art/100x100bb.png'}]}
        return route.fulfill(status=200, headers={'Access-Control-Allow-Origin': '*', 'Content-Type': 'application/json'},
                             body=json.dumps(body))
    return route.fulfill(status=200, headers={'Access-Control-Allow-Origin': '*', 'Content-Type': 'image/png'}, body=png())


STORAGE_MODULE = 'js/storage/storage-interface.js'
PRESET_LINE = re.compile(r"^export const DEFAULT_GOOGLE_CLIENT_ID = '[^']*';$", re.M)


def preset_module(preset):
    with open(os.path.join(root, STORAGE_MODULE), encoding='utf-8', newline='') as fh:
        src = fh.read()
    out, n = PRESET_LINE.subn(lambda _m: f'export const DEFAULT_GOOGLE_CLIENT_ID = {json.dumps(preset)};', src)
    if n != 1:
        failures.append(f'DEFAULT_GOOGLE_CLIENT_ID line not found once in {STORAGE_MODULE} ({n})')
    return out


def seed_script(local, gis_mode):
    lines = [f'window.__gisMode = {json.dumps(gis_mode)};', "if (!sessionStorage.getItem('__seeded')) {"]
    for k, v in (local or {}).items():
        lines.append(f'localStorage.setItem({json.dumps(k)}, {json.dumps(json.dumps(v))});')
    lines.append("sessionStorage.setItem('__seeded', '1');}")
    return ''.join(lines)


errors, failures, results = [], [], []
dialog_answers = []  # answers for the next confirm()/prompt() calls: True/False or the prompt text
dialog_log = []


def on_dialog(dialog):
    dialog_log.append(f'{dialog.type}: {dialog.message}' + (f' [{dialog.default_value}]' if dialog.default_value else ''))
    answer = dialog_answers.pop(0) if dialog_answers else True
    if answer is False:
        dialog.dismiss()
    elif isinstance(answer, str):
        dialog.accept(answer)
    else:
        dialog.accept()


class Run:
    def __init__(self, browser, local=None, drive=None, preset='', gis_mode='ok'):
        self.ctx = browser.new_context(service_workers='block', locale='de-DE', timezone_id='Europe/Berlin')
        self.ctx.set_default_timeout(5000)
        self.drive = drive or FakeDrive(remote=None, folders=False)
        pg = self.pg = self.ctx.new_page()
        pg.on('pageerror', lambda e: errors.append(f'pageerror: {e}'))
        pg.on('dialog', on_dialog)

        def router(route):
            url = route.request.url
            if url.startswith(base) and urlparse(url).path == f'/{STORAGE_MODULE}':
                return route.fulfill(status=200, content_type='text/javascript; charset=utf-8', body=preset_module(preset))
            if url.startswith(base):
                return route.continue_()
            if url.startswith('https://www.googleapis.com/'):
                return self.drive.handle(route)
            if url.startswith('https://generativelanguage.googleapis.com/'):
                return gemini(route)
            if url.startswith('https://itunes.apple.com/'):
                return itunes(route)
            return route.abort()

        pg.route('**/*', router)
        pg.add_init_script(seed_script(local, gis_mode))
        pg.add_init_script(GIS_MOCK)
        pg.add_init_script(RECORDER)
        pg.clock.set_fixed_time(NOW)
        pg.goto(f'{base}/index.html', wait_until='load')
        pg.wait_for_function("document.getElementById('sync-status-label').textContent !== ''")
        pg.wait_for_timeout(200)

    def drain(self):
        rec = self.pg.evaluate('() => { const r = window.__rec; window.__rec = { toasts: [], badges: r.badges.slice(-1) }; return r; }')
        log = list(dialog_log)
        dialog_log.clear()
        return rec['toasts'], rec['badges'], log

    def snap(self, step, toasts=0, wait=None):
        """Waits for `toasts` new toasts (and the `wait` JS condition), then records the screen."""
        pg = self.pg
        if toasts:
            try:
                pg.wait_for_function(f'window.__rec.toasts.length >= {toasts}')
            except Exception:
                failures.append(f'{step}: expected {toasts} toast(s)')
        if wait:
            try:
                pg.wait_for_function(wait)
            except Exception:
                failures.append(f'{step}: condition not met: {wait}')
        pg.wait_for_timeout(150)
        toast_list, badges, dialogs = self.drain()
        entry = {'step': step, **pg.evaluate(SNAPSHOT), 'toasts': toast_list, 'badges': badges, 'dialogs': dialogs}
        results.append(norm(entry))
        print('  recorded:', step)

    def record(self, step, value):
        """A multi-line text (an export) is stored as its lines; anything else as it is."""
        if isinstance(value, str) and '\n' in value:
            value = value.split('\n')
        results.append(norm({'step': step, 'value': value}))
        print('  recorded:', step)

    def stored(self, key):
        return self.pg.evaluate(f'localStorage.getItem({json.dumps(key)})')

    def close_dialog(self, dialog_id):
        self.pg.click(f'#{dialog_id} .modal-footer [data-close-modal="{dialog_id}"]')

    def close(self):
        self.ctx.close()


def main_walk(b):
    print('1. empty state, demo, views, filters, groupings, every dialog')
    r = Run(b)
    pg = r.pg
    r.record('static', pg.evaluate(STATIC))
    r.snap('empty')
    pg.click('#empty-settings-btn')
    r.snap('empty: settings without a Client ID')
    r.close_dialog('settings-modal')
    pg.click('#empty-drive-btn')
    r.snap('empty: Drive without a Client ID', toasts=1)
    r.close_dialog('settings-modal')

    pg.click('#empty-demo-btn')
    r.snap('demo: grid', toasts=1)
    r.record('demo: stored catalog', r.stored(CATALOG_KEY))
    pg.click('#btn-view-list')
    r.snap('demo: list')
    pg.click('#btn-view-grid')
    for sid in ['builtin-artist', 'builtin-genre-year', 'builtin-recent']:
        pg.click(f'.sort-pill[data-sort-id="{sid}"]')
        r.snap(f'sorting {sid}: grid')
        pg.click('#btn-view-list')
        r.snap(f'sorting {sid}: list')
        pg.click('#btn-view-grid')
    pg.click('.sort-pill[data-sort-id="builtin-shelf"]')

    pg.click('#format-chips .chip[data-format="Kassette"]')
    r.snap('filter: no hits')
    pg.click('#format-chips .chip[data-format="CD"]')
    r.snap('filter: CD')
    pg.click('#format-chips .chip[data-format="all"]')
    pg.select_option('#genre-filter', 'Jazz')
    r.snap('filter: genre Jazz')
    pg.select_option('#genre-filter', 'all')
    pg.fill('#search-input', 'kind of')
    r.snap('filter: search')
    pg.fill('#search-input', '')
    pg.dispatch_event('#search-input', 'input')

    # Media editor: new item with an official cover.
    pg.click('#btn-add-media')
    r.snap('media: new')
    pg.click('#btn-search-cover')
    r.snap('media: search without artist or title', toasts=1)
    pg.fill('#field-artist', 'Fake Artist')
    pg.fill('#field-title', 'Fake Album')
    pg.click('#btn-search-cover')
    r.snap('media: cover results', wait="document.querySelectorAll('.cover-result-btn').length > 0")
    pg.click('.cover-result-btn')
    r.snap('media: official cover chosen')
    pg.click('#btn-save-media')
    r.snap('media: saved new item', toasts=1, wait="!document.getElementById('media-modal').open")

    # Media editor: edit, photo, AI without a key, delete.
    pg.click('.media-card[data-item-id="demo-1"]')
    r.snap('media: edit', wait="document.getElementById('media-modal').open")
    pg.set_input_files('#media-photo-input', files=[{'name': 'cover.png', 'mimeType': 'image/png', 'buffer': png()}])
    r.snap('media: photo picked', wait="document.getElementById('media-ai-status').textContent.includes('KB')")
    pg.click('#btn-ai-analyze')
    r.snap('media: AI without a key', toasts=1)
    r.close_dialog('media-modal')
    pg.click('.media-card[data-item-id="demo-6"]')
    pg.wait_for_function("document.getElementById('media-modal').open")
    dialog_answers.append(False)
    pg.click('#btn-delete-media')
    r.snap('media: delete cancelled')
    pg.click('#btn-delete-media')
    r.snap('media: deleted', toasts=1, wait="!document.getElementById('media-modal').open")

    # Settings: key, test, Client ID, Konfig-Code.
    pg.click('#btn-open-settings')
    r.snap('settings: open')
    pg.click('#btn-test-gemini')
    r.snap('settings: test without a key', wait="document.getElementById('gemini-test-result').textContent.startsWith('✕')")
    pg.fill('#setting-gemini-key', GEMINI_KEY)
    pg.click('#btn-save-settings')
    r.snap('settings: saved', toasts=1)
    pg.click('#btn-test-gemini')
    r.snap('settings: test ok', wait="document.getElementById('gemini-test-result').textContent.startsWith('✓')")
    pg.click('#btn-copy-config-code')
    r.snap('settings: Konfig-Code copied', toasts=1)
    for i, answer in enumerate(['', 'hallo', 'PLATTENREGAL_CFG:eyJnb29nbGVD', 'PLATTENREGAL_CFG:e30=']):
        dialog_answers.append(answer)
        pg.click('#btn-import-config-code')
        r.snap(f'settings: Konfig-Code error {i}', toasts=1)
    dialog_answers.append(False)
    pg.click('#btn-import-config-code')
    r.snap('settings: Konfig-Code import cancelled')
    pg.fill('#setting-client-id', CLIENT_ID)
    pg.click('#btn-save-settings')
    r.snap('settings: Client ID saved', toasts=1)
    pg.click('#btn-copy-config-code')
    pg.wait_for_function('Boolean(window.__clip)')
    code = pg.evaluate('window.__clip')
    dialog_answers.append(code)
    pg.click('#btn-import-config-code')
    r.snap('settings: Konfig-Code imported', toasts=2)
    pg.click('#btn-help-gemini')
    r.snap('help: Gemini')
    pg.click('#help-modal details summary')
    r.snap('help: Gemini, details open')
    r.close_dialog('help-modal')
    pg.click('#btn-help-client-id')
    r.snap('help: Client ID')
    r.close_dialog('help-modal')
    r.close_dialog('settings-modal')
    r.record('settings: stored', r.stored(SETTINGS_KEY))

    # AI photo recognition with a key.
    pg.click('.media-card[data-item-id="demo-2"]')
    pg.wait_for_function("document.getElementById('media-modal').open")
    pg.set_input_files('#media-photo-input', files=[{'name': 'cover.png', 'mimeType': 'image/png', 'buffer': png()}])
    pg.wait_for_function("!document.getElementById('btn-ai-analyze').disabled")
    pg.click('#btn-ai-analyze')
    r.snap('media: AI recognized', toasts=1)
    r.close_dialog('media-modal')

    # Rule sortings: one per grouping.
    pg.click('#btn-manage-sortings')
    r.snap('sortings: manager')
    groupings = [('none', 'Ohne Gruppen'), ('genre', 'Nach Genre'), ('format', 'Nach Format'), ('decade', 'Nach Jahrzehnt'),
                 ('artistLetter', 'Nach Buchstabe'), ('rating', 'Nach Bewertung')]
    for i, (group_by, name) in enumerate(groupings):
        if i:
            pg.click('#btn-manage-sortings')
        pg.fill('#sort-name', name)
        pg.select_option('#sort-group-by', group_by)
        pg.select_option('#sort-c1-field', 'year')
        pg.select_option('#sort-c1-dir', 'desc')
        pg.select_option('#sort-c2-field', 'artist' if i % 2 else '')
        pg.select_option('#sort-c3-field', 'rating' if i == 2 else '')
        pg.click('#custom-sort-form button[type="submit"]')
        r.snap(f'sortings: saved {group_by}', toasts=1)
        r.close_dialog('sort-modal')
        r.snap(f'grouping {group_by}: grid')
        pg.click('#btn-view-list')
        r.snap(f'grouping {group_by}: list')
        pg.click('#btn-view-grid')
    pg.click('#btn-manage-sortings')
    pg.click('.js-edit-sort >> nth=2')
    r.snap('sortings: editing')
    pg.click('#btn-sort-reset')
    dialog_answers.append(False)
    pg.click('.js-del-sort >> nth=0')
    pg.click('.js-del-sort >> nth=0')
    r.snap('sortings: one deleted')
    r.close_dialog('sort-modal')
    r.record('sortings: stored catalog', r.stored(CATALOG_KEY))

    # AI sorting.
    pg.click('#btn-ai-sort')
    r.snap('ai: open')
    pg.click('#ai-presets .chip >> nth=1')
    r.snap('ai: preset chosen')
    pg.click('#btn-run-ai-sort')
    r.snap('ai: suggestion', wait="!document.getElementById('ai-sort-preview').hidden")
    pg.click('#btn-save-ai-sort')
    r.snap('ai: saved', toasts=1)
    pg.click('#btn-add-media')
    pg.fill('#field-artist', 'Neu Artist')
    pg.fill('#field-title', 'Neu Album')
    pg.click('#btn-save-media')
    r.snap('ai: view with a newer item', toasts=1, wait="!document.getElementById('media-modal').open")
    pg.click('#btn-ai-sort')
    pg.click('#btn-apply-ai-to-shelf')
    r.snap('ai: applied to the shelf', toasts=1)
    r.record('ai: stored catalog', r.stored(CATALOG_KEY))

    # Shelf editor.
    pg.click('#btn-edit-shelf')
    r.snap('shelf: editor')
    pg.fill('#new-section-name', 'Fach X – Neu')
    pg.click('#btn-add-section')
    r.snap('shelf: section added')
    pg.select_option('#adopt-sorting-select', 'builtin-genre-year')
    pg.click('#btn-adopt-sorting')
    r.snap('shelf: sorting adopted', toasts=1)
    pg.click('.js-sec-del >> nth=0')
    r.snap('shelf: section deleted')
    r.close_dialog('shelf-modal')
    r.snap('shelf: view after editing')
    r.record('shelf: stored catalog', r.stored(CATALOG_KEY))

    # Exports and import.
    pg.click('#btn-open-settings')
    with pg.expect_download() as dl:
        pg.click('#btn-export-md')
    with open(dl.value.path(), encoding='utf-8') as fh:
        r.record('export: Markdown ' + dl.value.suggested_filename, fh.read())
    with pg.expect_download() as dl:
        pg.click('#btn-export-json')
    with open(dl.value.path(), encoding='utf-8') as fh:
        r.record('export: JSON ' + dl.value.suggested_filename, fh.read())
    pg.set_input_files('#import-json-input', files=[{'name': 'x.json', 'mimeType': 'application/json',
                                                     'buffer': json.dumps(REMOTE_THREE).encode()}])
    r.snap('import: done', toasts=1)
    pg.set_input_files('#import-json-input', files=[{'name': 'y.json', 'mimeType': 'application/json',
                                                     'buffer': b'{"items": ['}])
    r.snap('import: broken file', toasts=1)
    pg.click('#btn-load-demo')  # Settings stay open after an import
    r.snap('settings: demo over a collection', toasts=1)
    pg.click('#btn-open-settings')
    pg.click('#btn-clear-local')
    r.snap('settings: cleared', toasts=1)
    r.close()


def drive_walk(b):
    print('2. Drive: badge states, conflicts, pull, push, errors')
    r = Run(b, {SETTINGS_KEY: CONNECTED, TOKEN_KEY: VALID_TOKEN, CATALOG_KEY: LOCAL_TWO}, FakeDrive(REMOTE_THREE))
    pg = r.pg
    r.snap('drive: connected without a baseline')
    pg.click('#btn-sync-status')
    r.snap('drive: conflict no-baseline', wait="document.getElementById('conflict-modal').open")
    pg.click('#btn-conflict-remote')
    r.snap('drive: Drive version taken', toasts=1)
    pg.click('#btn-open-settings')
    r.snap('drive: settings connected')
    pg.click('#btn-gdrive-sync-now')
    r.snap('drive: up to date', toasts=1)
    pg.click('#btn-gdrive-disconnect')
    r.snap('drive: disconnected', toasts=1)
    r.close()

    d = FakeDrive(REMOTE_THREE)
    r = Run(b, {SETTINGS_KEY: {**LINKED, 'lastRemoteModifiedTime': M0, 'lastSyncedLocalUpdatedAt': L0},
                TOKEN_KEY: VALID_TOKEN, CATALOG_KEY: LOCAL_TWO}, d)
    r.pg.click('#btn-sync-status')
    r.snap('drive: conflict remote-changed', wait="document.getElementById('conflict-modal').open")
    r.pg.click('#btn-conflict-local')
    r.snap('drive: local version uploaded', toasts=1)
    r.close()

    r = Run(b, {SETTINGS_KEY: {**LINKED, 'lastRemoteModifiedTime': M1, 'lastSyncedLocalUpdatedAt': L0},
                TOKEN_KEY: VALID_TOKEN, CATALOG_KEY: LOCAL_EMPTY}, FakeDrive(REMOTE_ONE))
    r.pg.click('#btn-sync-status')
    r.snap('drive: conflict local-emptied', wait="document.getElementById('conflict-modal').open")
    r.pg.keyboard.press('Escape')
    r.snap('drive: conflict closed without a choice')
    r.close()

    r = Run(b, {SETTINGS_KEY: {**LINKED, 'lastRemoteModifiedTime': M0, 'lastSyncedLocalUpdatedAt': L0},
                TOKEN_KEY: VALID_TOKEN, CATALOG_KEY: LOCAL_SYNCED}, FakeDrive(REMOTE_THREE))
    r.pg.click('#btn-sync-status')
    r.snap('drive: pulled', toasts=1)
    r.close()

    r = Run(b, {SETTINGS_KEY: CONNECTED, TOKEN_KEY: VALID_TOKEN, CATALOG_KEY: LOCAL_TWO}, FakeDrive(None, folders=False))
    r.pg.click('#btn-sync-status')
    r.snap('drive: created on Drive', toasts=1)
    r.close()

    r = Run(b, {SETTINGS_KEY: {**LINKED, 'lastRemoteModifiedTime': M1, 'lastSyncedLocalUpdatedAt': L1},
                TOKEN_KEY: EXPIRED, CATALOG_KEY: LOCAL_TWO}, FakeDrive(REMOTE_THREE))
    r.snap('drive: reconnect needed')
    r.pg.click('#btn-open-settings')
    r.snap('drive: settings while reconnect is needed')
    r.close_dialog('settings-modal')
    r.pg.click('#btn-sync-status')
    r.snap('drive: reconnected', toasts=1)
    r.drive.fail = 'abort'
    r.pg.click('#btn-sync-status')
    r.snap('drive: offline', toasts=1)
    r.drive.fail = 500
    r.pg.click('#btn-sync-status')
    r.snap('drive: error', toasts=1)
    r.close()

    print('3. Drive: connect from the empty state, sign-in cancelled, preset Client ID')
    r = Run(b, {SETTINGS_KEY: {'googleClientId': CLIENT_ID, 'autoSync': False}}, FakeDrive(REMOTE_THREE), gis_mode='cancel')
    r.snap('drive: empty state with a Client ID')
    r.pg.click('#empty-drive-btn')
    r.snap('drive: sign-in cancelled', toasts=1)
    r.pg.evaluate("window.__gisMode = 'ok'")
    r.pg.click('#empty-drive-btn')
    r.snap('drive: connected from the empty state', toasts=1)
    r.close()

    r = Run(b, {}, preset='123456-fake.apps.googleusercontent.com')
    r.snap('preset: empty state')
    r.pg.click('#btn-open-settings')
    r.snap('preset: settings')
    r.pg.click('#btn-help-client-id')
    r.snap('preset: help')
    r.close()


try:
    with sync_playwright() as p:
        launch = {'args': ['--no-proxy-server']}
        if os.path.exists(CHROME):
            launch['executable_path'] = CHROME
        b = p.chromium.launch(**launch)
        main_walk(b)
        drive_walk(b)
        b.close()
except Exception as exc:
    failures.append(f'exception: {exc}')
    print('FAILED:', exc)
finally:
    srv.shutdown()

text = json.dumps(results, ensure_ascii=False, indent=1) + '\n'
if not failures and not errors:
    if WRITE:
        with open(BASELINE, 'w', encoding='utf-8', newline='') as fh:
            fh.write(text)
        print('baseline written:', BASELINE)
    else:
        with open(BASELINE, encoding='utf-8', newline='') as fh:
            expected = fh.read()
        if text != expected:
            want = json.loads(expected)

            def lines(entry):
                """An entry as lines for the diff; a stored catalog (one JSON line) pretty-printed."""
                if entry is None:
                    return []
                shown = dict(entry)
                if isinstance(shown.get('value'), str) and shown['value'].startswith('{'):
                    shown['value'] = json.loads(shown['value'])
                return json.dumps(shown, ensure_ascii=False, indent=1).splitlines()

            for i in range(max(len(want), len(results))):
                a = want[i] if i < len(want) else None
                c = results[i] if i < len(results) else None
                if a != c:
                    failures.append(f'differs from the baseline at entry {i} ({(a or c)["step"]})')
                    print('\n'.join(difflib.unified_diff(lines(a), lines(c), 'baseline', 'now', lineterm='')))
                    break
            if not failures:
                failures.append('differs from the baseline (formatting)')

for e in errors:
    print(e)
for f in failures:
    print('FAIL:', f)
ok = not failures and not errors
print('E2E', 'PASS' if ok else 'FAIL')
sys.exit(0 if ok else 1)
