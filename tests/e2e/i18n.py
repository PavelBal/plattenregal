# E2E baseline of every visible text (issue #24): walks the empty state, the demo collection in
# grid and list view, every grouping, the filters, every dialog, the help guides, the exports and
# the Drive states and dialogs, and compares what the user sees (visible text, placeholder,
# title, aria-label, alt, field values), toasts, badge labels, confirm/prompt texts, the exported
# files and the stored catalog with tests/e2e/i18n_baseline.de.json (German browser) and
# tests/e2e/i18n_baseline.en.json (English browser, English data typed). The English walk must
# show no German text apart from data. Then the language scenarios: detection at the first
# start, the switch in Settings (at once, no request, no catalog change, typed fields kept), the
# stored choice after a reload, a German catalog shown in English, equal stored catalogs from the
# same actions in both languages apart from the content the app creates, every dialog and the
# conflict texts after a switch, and the help guides after a switch.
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
BASELINES = {lang: os.path.join(root, 'tests', 'e2e', f'i18n_baseline.{lang}.json') for lang in ('de', 'en')}
LOCALES = {'de': 'de-DE', 'en': 'en-GB'}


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


def catalog(items, updated, section):
    return {'schemaVersion': 4, 'updatedAt': updated, 'revision': 2, 'items': items,
            'shelf': {'sections': [{'id': 'sec-1', 'name': section, 'itemIds': [i['id'] for i in items]}]}}


# What the user types and the data the fixtures hold, in the walk's language.
TEXTS = {
    'de': {'section': 'Fach 1 – Vinyl', 'newSection': 'Fach X – Neu', 'newArtist': 'Neu Artist', 'newTitle': 'Neu Album',
           'noCode': 'hallo', 'sortings': ['Ohne Gruppen', 'Nach Genre', 'Nach Format', 'Nach Jahrzehnt', 'Nach Buchstabe',
                                           'Nach Bewertung']},
    'en': {'section': 'Section 1 – Vinyl', 'newSection': 'Section X – New', 'newArtist': 'New Artist', 'newTitle': 'New Album',
           'noCode': 'hello', 'sortings': ['No groups', 'By genre', 'By format', 'By decade', 'By letter', 'By rating']}
}


def fixtures(lang):
    section = TEXTS[lang]['section']
    f = {}
    f['LOCAL_TWO'] = catalog([item(1, 'Local Artist', 'Local One'), item(2, 'Local Artist', 'Local Two', 'CD')], L1, section)
    f['LOCAL_SYNCED'] = {**f['LOCAL_TWO'], 'updatedAt': L0}
    f['LOCAL_EMPTY'] = catalog([], L1, section)
    f['REMOTE_THREE'] = catalog([item(7, 'Remote Artist', 'Remote One'), item(8, 'Remote Artist', 'Remote Two', 'Kassette'),
                                 item(9, 'Remote Artist', 'Remote Three', 'CD')], '2026-11-28T16:44:00.000Z', section)
    f['REMOTE_ONE'] = catalog([item(7, 'Remote Artist', 'Remote One')], '2026-11-28T16:44:00.000Z', section)
    return f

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
    // Not while js/i18n/boot.js hides the page: nobody sees the inline German label then.
    const hidden = document.documentElement.classList.contains('i18n-pending');
    if (lbl && !hidden && lbl.textContent !== lastBadge) {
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
        self.hold_uploads = False  # hold catalog uploads until release()
        self.held = []  # answers of held uploads

    def release(self, lose_answer=False):
        """Lands the held uploads on Drive and answers them, or (lose_answer) drops the answer."""
        held, self.held = self.held, []
        for answer in held:
            answer(lose_answer)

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

            def land(lose_answer=False):
                self.catalog = json.loads(parts[parts.index('Content-Type: application/json') + 2])
                self.modified = M2
                self.uploads += 1
                if lose_answer:
                    return route.abort()
                return reply({'id': 'file-1', 'modifiedTime': self.modified})

            if self.hold_uploads:
                return self.held.append(land)
            return land()
        return reply({'error': {'code': 400, 'message': 'unexpected'}}, 400)


def gemini(route):
    """Answers by the shape of the request, not by its words."""
    req = route.request
    cors = {'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': '*',
            'Access-Control-Allow-Methods': 'POST, OPTIONS'}
    if req.method == 'OPTIONS':
        return route.fulfill(status=204, headers=cors)
    parts = json.loads(req.post_data)['contents'][0]['parts']
    english = parts[0]['text'].startswith(('You are', 'Answer with'))  # the prompt's language
    gemini_prompts.append(parts[0]['text'])
    if any('inlineData' in p for p in parts):
        answer = {'artist': 'Fake Artist', 'title': 'Fake Album', 'format': 'CD', 'year': 1999, 'genre': 'Pop',
                  'subgenres': ['Synth-Pop'], 'label': 'Fake Label', 'catalogNumber': 'FK-1',
                  'notes': 'Fake note' if english else 'Fake Notiz', 'confidence': 'high'}
    elif len(parts[0]['text']) < 60:
        answer = {'ok': True}
    else:
        ids = [i['id'] for i in json.loads(parts[0]['text'].rsplit('\n', 1)[1])]
        if english:
            answer = {'name': 'Mood journey', 'description': 'From quiet to loud.',
                      'groups': [{'title': 'Quiet', 'rationale': 'For the evening', 'itemIds': ids[:2]},
                                 {'title': 'Loud', 'rationale': '', 'itemIds': ids[2:3]}]}
        else:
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


errors, failures = [], []
RESULTS = {'de': [], 'en': []}  # recorded entries per walk language
gemini_prompts = []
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
    """One browser context. lang: the walk whose RESULTS the snaps go to (and its browser locale);
    locale overrides the browser locale."""

    def __init__(self, browser, local=None, drive=None, preset='', gis_mode='ok', lang='de', locale=None, viewport=None):
        self.lang = lang
        extra = {'viewport': viewport} if viewport else {}
        self.ctx = browser.new_context(service_workers='block', locale=locale or LOCALES[lang], timezone_id='Europe/Berlin', **extra)
        self.ctx.set_default_timeout(5000)
        self.drive = drive or FakeDrive(remote=None, folders=False)
        self.requests = []  # every request the page made
        pg = self.pg = self.ctx.new_page()
        pg.on('pageerror', lambda e: errors.append(f'pageerror: {e}'))
        pg.on('dialog', on_dialog)

        def router(route):
            url = route.request.url
            self.requests.append(url)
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
        RESULTS[self.lang].append(norm(entry))
        print('  recorded:', step)

    def record(self, step, value):
        """A multi-line text (an export) is stored as its lines; anything else as it is."""
        if isinstance(value, str) and '\n' in value:
            value = value.split('\n')
        RESULTS[self.lang].append(norm({'step': step, 'value': value}))
        print('  recorded:', step)

    def stored(self, key):
        return self.pg.evaluate(f'localStorage.getItem({json.dumps(key)})')

    def close_dialog(self, dialog_id):
        self.pg.click(f'#{dialog_id} .modal-footer [data-close-modal="{dialog_id}"]')

    def close(self):
        self.ctx.close()


def main_walk(b, lang):
    print(f'1. [{lang}] empty state, demo, views, filters, groupings, every dialog')
    tx, f = TEXTS[lang], fixtures(lang)
    r = Run(b, lang=lang)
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
    for i, answer in enumerate(['', tx['noCode'], 'PLATTENREGAL_CFG:eyJnb29nbGVD', 'PLATTENREGAL_CFG:e30=']):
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
    groupings = list(zip(['none', 'genre', 'format', 'decade', 'artistLetter', 'rating'], tx['sortings']))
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
    pg.fill('#field-artist', tx['newArtist'])
    pg.fill('#field-title', tx['newTitle'])
    pg.click('#btn-save-media')
    r.snap('ai: view with a newer item', toasts=1, wait="!document.getElementById('media-modal').open")
    pg.click('#btn-ai-sort')
    pg.click('#btn-apply-ai-to-shelf')
    r.snap('ai: applied to the shelf', toasts=1)
    r.record('ai: stored catalog', r.stored(CATALOG_KEY))

    # Shelf editor.
    pg.click('#btn-edit-shelf')
    r.snap('shelf: editor')
    pg.fill('#new-section-name', tx['newSection'])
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
                                                     'buffer': json.dumps(f['REMOTE_THREE']).encode()}])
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


def drive_walk(b, lang):
    print(f'2. [{lang}] Drive: badge states, conflicts, pull, push, errors')
    f = fixtures(lang)
    LOCAL_TWO, LOCAL_SYNCED, LOCAL_EMPTY = f['LOCAL_TWO'], f['LOCAL_SYNCED'], f['LOCAL_EMPTY']
    REMOTE_THREE, REMOTE_ONE = f['REMOTE_THREE'], f['REMOTE_ONE']
    r = Run(b, {SETTINGS_KEY: CONNECTED, TOKEN_KEY: VALID_TOKEN, CATALOG_KEY: LOCAL_TWO}, FakeDrive(REMOTE_THREE), lang=lang)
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
                TOKEN_KEY: VALID_TOKEN, CATALOG_KEY: LOCAL_TWO}, d, lang=lang)
    r.pg.click('#btn-sync-status')
    r.snap('drive: conflict remote-changed', wait="document.getElementById('conflict-modal').open")
    r.pg.click('#btn-conflict-local')
    r.snap('drive: local version uploaded', toasts=1)
    r.close()

    r = Run(b, {SETTINGS_KEY: {**LINKED, 'lastRemoteModifiedTime': M1, 'lastSyncedLocalUpdatedAt': L0},
                TOKEN_KEY: VALID_TOKEN, CATALOG_KEY: LOCAL_EMPTY}, FakeDrive(REMOTE_ONE), lang=lang)
    r.pg.click('#btn-sync-status')
    r.snap('drive: conflict local-emptied', wait="document.getElementById('conflict-modal').open")
    r.pg.keyboard.press('Escape')
    r.snap('drive: conflict closed without a choice')
    r.close()

    r = Run(b, {SETTINGS_KEY: {**LINKED, 'lastRemoteModifiedTime': M0, 'lastSyncedLocalUpdatedAt': L0},
                TOKEN_KEY: VALID_TOKEN, CATALOG_KEY: LOCAL_SYNCED}, FakeDrive(REMOTE_THREE), lang=lang)
    r.pg.click('#btn-sync-status')
    r.snap('drive: pulled', toasts=1)
    r.close()

    r = Run(b, {SETTINGS_KEY: CONNECTED, TOKEN_KEY: VALID_TOKEN, CATALOG_KEY: LOCAL_TWO}, FakeDrive(None, folders=False), lang=lang)
    r.pg.click('#btn-sync-status')
    r.snap('drive: created on Drive', toasts=1)
    r.close()

    r = Run(b, {SETTINGS_KEY: {**LINKED, 'lastRemoteModifiedTime': M1, 'lastSyncedLocalUpdatedAt': L1},
                TOKEN_KEY: EXPIRED, CATALOG_KEY: LOCAL_TWO}, FakeDrive(REMOTE_THREE), lang=lang)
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

    print(f'3. [{lang}] Drive: connect from the empty state, sign-in cancelled, preset Client ID')
    r = Run(b, {SETTINGS_KEY: {'googleClientId': CLIENT_ID, 'autoSync': False}}, FakeDrive(REMOTE_THREE), gis_mode='cancel', lang=lang)
    r.snap('drive: empty state with a Client ID')
    r.pg.click('#empty-drive-btn')
    r.snap('drive: sign-in cancelled', toasts=1)
    r.pg.evaluate("window.__gisMode = 'ok'")
    r.pg.click('#empty-drive-btn')
    r.snap('drive: connected from the empty state', toasts=1)
    r.close()

    r = Run(b, {}, preset='123456-fake.apps.googleusercontent.com', lang=lang)
    r.snap('preset: empty state')
    r.pg.click('#btn-open-settings')
    r.snap('preset: settings')
    r.pg.click('#btn-help-client-id')
    r.snap('preset: help')
    r.close()



# --- "No German left" in English mode ---

# German words and letters that never belong in the English UI. Data is checked too, so the
# English walk types English data; these data texts are the same in both languages.
GERMAN = re.compile(r'[äöüßÄÖÜ„]|\b(und|oder|nicht|der|die|das|dem|den|mit|für|auf|ist|bitte|Medien|Medium|Fach|Regal|'
                    r'Einstellungen|Sortierung|Schließen|Abbrechen|Speichern|Löschen|Lokal|Keine|Alle|Gruppe|Gruppen|'
                    r'Hinzugefügt|Interpret|Jahr|Bewertung|Zustand|Notizen|Sonstiges|Kassette|Trennen|Stand|Neu|Gerät|'
                    r'Sammlung|Katalog|Datei|Hilfe|Tippe|Fertig|Ansicht)\b')
DATA_SAME_IN_BOTH = ['Christian Löffler', 'Sprache / Language', 'Deutsch']


def german_in(text):
    for allowed in DATA_SAME_IN_BOTH:
        text = text.replace(allowed, '')
    m = GERMAN.search(text)
    return m.group(0) if m else None


def german_leftovers(entries):
    """Visible texts, attributes, toasts, badges, dialogs and exports of English entries with
    German in them. Stored catalogs and the JSON export are data: builtin sortings keep their
    German canonical names there, and format values stay 'Kassette' / 'Sonstiges'."""
    found = []
    for entry in entries:
        step = entry['step']
        if 'stored' in step or step.startswith('export: JSON'):
            continue
        texts = []
        if 'value' in entry:
            value = entry['value']
            texts = value if isinstance(value, list) else [str(value)]
        else:
            texts = [entry['title'], *entry['text'], *entry['attrs'], *entry['toasts'], *entry['badges'], *entry['dialogs']]
        for text in texts:
            if text.startswith(('option[value] ', 'a[href] ')):
                continue  # stored values and link targets
            word = german_in(text)
            if word:
                found.append(f'{step}: "{word}" in {text[:120]}')
    return found


def visible_dialog_text(pg, dialog_id):
    """The visible text and text attributes of an open dialog."""
    return pg.evaluate("""(id) => {
      const d = document.getElementById(id);
      const out = d.innerText.split('\\n').filter((l) => l.trim());
      for (const el of d.querySelectorAll('*')) {
        if (!el.checkVisibility()) continue;
        for (const a of ['placeholder', 'title', 'aria-label', 'alt']) if (el.getAttribute(a)) out.push(el.getAttribute(a));
        if (el.tagName === 'SELECT') out.push(el.selectedOptions[0]?.text ?? '');
      }
      return out;
    }""", dialog_id)


def check(cond, message):
    if not cond:
        failures.append(message)
        print('  FAIL:', message)
    else:
        print('  ok:', message)


def settings_stored(r):
    raw = r.stored(SETTINGS_KEY)
    return json.loads(raw) if raw else {}


def header_stats(pg):
    return pg.evaluate("document.getElementById('catalog-stats').textContent")


def pills(pg):
    return pg.evaluate("[...document.querySelectorAll('.sort-pill')].map((b) => b.textContent.trim())")


def switch_language(r, lang):
    """Selects the language in the open Settings (focused, as a tap or the keyboard leaves it)."""
    r.pg.focus('#setting-language')
    r.pg.select_option('#setting-language', lang)
    r.pg.wait_for_function(f"document.documentElement.lang === '{lang}'")


def export_json(r):
    """The JSON export of the catalog in memory (Settings open)."""
    with r.pg.expect_download() as dl:
        r.pg.click('#btn-export-json')
    with open(dl.value.path(), encoding='utf-8') as fh:
        return fh.read()


def shelf_section_names(pg):
    """The shelf sections in memory, as the new-item editor lists them."""
    pg.click('#btn-add-media')
    names = pg.evaluate("[...document.querySelectorAll('#field-shelf-section option')].map((o) => o.text)")[1:]
    pg.click('#media-modal [data-close-modal="media-modal"] >> nth=0')
    return names


# --- Language scenarios ---

def scenario_first_start(b):
    print('4. first start: the browser language decides, nothing is stored')
    for locale, want, stats in [('de-DE', 'de', '0 Medien (0 Vinyl · 0 CD)'), ('en-GB', 'en', '0 items (0 Vinyl · 0 CD)'),
                                ('en-US', 'en', '0 items (0 Vinyl · 0 CD)'), ('fr-FR', 'de', '0 Medien (0 Vinyl · 0 CD)')]:
        r = Run(b, locale=locale)
        pg = r.pg
        check(pg.evaluate('document.documentElement.lang') == want, f'{locale}: <html lang> is {want}')
        check(not pg.evaluate("document.documentElement.classList.contains('i18n-pending')"), f'{locale}: page shown')
        check(header_stats(pg) == stats, f'{locale}: header "{stats}"')
        check(pg.evaluate("document.getElementById('sync-status-label').textContent") == ('Local' if want == 'en' else 'Lokal'),
              f'{locale}: badge in {want}')
        pg.click('#btn-view-list')  # saves the settings
        pg.click('#btn-open-settings')
        check(pg.eval_on_selector('#setting-language', 'el => el.value') == want, f'{locale}: the choice shows {want}')
        check(settings_stored(r).get('language') is None, f'{locale}: the detected language is not stored')
        r.close()
    # The default shelf sections of a new device are named in its language.
    r = Run(b, locale='en-GB')
    r.pg.click('#empty-add-btn')
    names = r.pg.evaluate("[...document.querySelectorAll('#field-shelf-section option')].map((o) => o.text)")
    check(names[1:] == ['Section 1 – Vinyl', 'Section 2 – CDs'], f'en-GB: new catalog sections {names[1:]}')
    r.close()


def scenario_switch(b):
    print('5. switch at once: no reload, no request, no catalog change, typed fields kept; reload keeps it')
    r = Run(b, {SETTINGS_KEY: {'autoSync': True}}, locale='de-DE')
    pg = r.pg
    pg.click('#empty-demo-btn')
    pg.wait_for_timeout(300)
    before = r.stored(CATALOG_KEY)
    pg.evaluate('window.__noReload = 1')
    pg.click('#btn-open-settings')
    pg.fill('#setting-gemini-key', 'typed-unsaved-key')
    pg.fill('#setting-client-id', 'typed-unsaved.example')
    r.requests.clear()
    switch_language(r, 'en')
    check(r.requests == [], f'the switch sends no request ({r.requests[:3]})')
    check(pg.evaluate('document.activeElement.id') == 'setting-language', 'the focus stays on the language choice')
    check(pg.evaluate('window.__noReload') == 1, 'no reload')
    check(pg.evaluate("document.getElementById('settings-modal').open"), 'Settings stay open')
    check(pg.input_value('#setting-gemini-key') == 'typed-unsaved-key', 'a typed, unsaved API key stays in its field')
    check(pg.input_value('#setting-client-id') == 'typed-unsaved.example', 'a typed, unsaved Client ID stays in its field')
    check(r.stored(CATALOG_KEY) == before, 'the stored catalog is unchanged (updatedAt, revision, content)')
    stored = settings_stored(r)
    check(stored.get('language') == 'en' and not stored.get('geminiApiKey') and not stored.get('googleClientId'),
          'only the language is stored, not the typed fields')
    check(pg.evaluate("document.querySelector('#settings-modal h2').textContent") == 'Settings & database', 'Settings in English')
    check(pg.evaluate('document.documentElement.lang') == 'en' and pg.title() == 'Plattenregal – CD & Vinyl Catalog',
          '<html lang> and title in English')
    check(header_stats(pg) == '6 items (4 Vinyl · 2 CD)', 'header in English')
    check(pills(pg)[:4] == ['🗄 My Shelf', 'Artist A–Z', 'Genre & year', 'New arrivals'], f'builtin pills in English {pills(pg)[:4]}')
    check(pg.evaluate("document.getElementById('sync-status-label').textContent") == 'Local', 'badge in English')
    check(pg.evaluate("document.getElementById('btn-gdrive-connect').textContent") == 'Connect with Google', 'connect button in English')
    r.requests.clear()
    switch_language(r, 'de')
    check(r.requests == [] and r.stored(CATALOG_KEY) == before, 'switching back: no request, catalog unchanged')
    check(header_stats(pg) == '6 Medien (4 Vinyl · 2 CD)' and pills(pg)[0] == '🗄 Mein Regal', 'German again')
    check(pg.input_value('#setting-gemini-key') == 'typed-unsaved-key', 'the typed key is still there')
    switch_language(r, 'en')
    r.close_dialog('settings-modal')
    pg.reload(wait_until='load')
    pg.wait_for_timeout(300)
    check(pg.evaluate('document.documentElement.lang') == 'en' and header_stats(pg) == '6 items (4 Vinyl · 2 CD)',
          'after a reload: still English (stored choice beats the German browser)')
    check(r.stored(CATALOG_KEY) == before, 'the catalog is still unchanged after the reload')
    r.close()
    r = Run(b, {SETTINGS_KEY: {'language': 'de'}}, locale='en-US')
    check(r.pg.evaluate('document.documentElement.lang') == 'de' and header_stats(r.pg) == '0 Medien (0 Vinyl · 0 CD)',
          'a stored German choice beats an English browser')
    r.close()
    # A device that never saved its catalog: the untouched new catalog's sections follow the switch.
    r = Run(b, locale='de-DE')
    r.pg.click('#btn-open-settings')
    switch_language(r, 'en')
    r.close_dialog('settings-modal')
    r.pg.click('#empty-add-btn')
    names = r.pg.evaluate("[...document.querySelectorAll('#field-shelf-section option')].map((o) => o.text)")
    check(names[1:] == ['Section 1 – Vinyl', 'Section 2 – CDs'] and r.stored(CATALOG_KEY) is None,
          'an unsaved new catalog takes the new language\'s section names, nothing is stored')
    r.close()


GERMAN_CATALOG = {
    'schemaVersion': 4, 'updatedAt': L1, 'revision': 9,
    'items': [
        {**item(1, 'Ólafur Arnalds', 're:member', 'Vinyl', 2018, 'Neoklassik / Ambient'), 'notes': '180g Pressung, extrem sauberer Klang',
         'tags': ['Entspannung', 'Fokus']},
        {**item(2, 'Tape Artist', 'Tape', 'Kassette', 1985, 'Sonstiges'), 'notes': 'Erstauflage'}
    ],
    'shelf': {'sections': [{'id': 'sec-1', 'name': 'Fach 1 – Vinyl (Wohnzimmer links)', 'itemIds': ['i1']},
                           {'id': 'sec-2', 'name': 'Fach 2 – Kassetten', 'itemIds': ['i2']}]},
    'sortings': [
        {'id': 'sort-1', 'name': 'Mein Regal', 'type': 'rules', 'builtin': False, 'groupBy': 'none',
         'description': 'Sortiert nach Interpret (↑) → Erscheinungsjahr (↓)',
         'criteria': [{'field': 'artist', 'direction': 'asc'}, {'field': 'year', 'direction': 'desc'}]},
        {'id': 'sort-2', 'name': 'Eigene Notiz', 'type': 'rules', 'builtin': False, 'groupBy': 'format',
         'description': 'Meine Beschreibung', 'criteria': [{'field': 'title', 'direction': 'asc'}]}
    ]
}


def scenario_german_catalog_in_english(b):
    print('6. a German catalog shown in English: data as stored, the app\'s labels translated')
    seeded = json.dumps(GERMAN_CATALOG)
    r = Run(b, {SETTINGS_KEY: {'language': 'en'}, CATALOG_KEY: GERMAN_CATALOG}, locale='de-DE')
    pg = r.pg
    text = pg.evaluate('document.body.innerText')
    check('Fach 1 – Vinyl (Wohnzimmer links)' in text and 'Fach 2 – Kassetten' in text, 'section names as stored')
    check('Neoklassik / Ambient' in text, 'genre as stored')
    badges = pg.evaluate("[...document.querySelectorAll('.media-badge')].map((e) => e.textContent)")
    check(badges == ['Vinyl', 'Cassette'], f'format badges translated {badges}')
    check(pills(pg) == ['🗄 My Shelf', 'Artist A–Z', 'Genre & year', 'New arrivals', 'Mein Regal', 'Eigene Notiz'],
          f'builtin pills translated, custom "Mein Regal" as stored {pills(pg)}')
    pg.click('.sort-pill[data-sort-id="sort-1"]')
    check(pg.evaluate("document.getElementById('active-sorting-desc').textContent") == 'Sorted by Artist (↑) → Release year (↓)',
          'a stored German generated description is generated in English')
    pg.click('.sort-pill[data-sort-id="sort-2"]')
    check(pg.evaluate("document.getElementById('active-sorting-desc').textContent") == 'Sorted by Album title (↑)',
          'any other stored rule description is replaced by the generated one')
    groups = pg.evaluate("[...document.querySelectorAll('.group-title')].map((e) => e.textContent)")
    check(groups == ['Cassette', 'Vinyl'], f'format groups translated {groups}')
    pg.click('.media-card[data-item-id="i1"]')
    pg.wait_for_function("document.getElementById('media-modal').open")
    check(pg.input_value('#field-notes') == '180g Pressung, extrem sauberer Klang' and pg.input_value('#field-tags') == 'Entspannung, Fokus',
          'notes and tags as stored')
    r.close_dialog('media-modal')
    pg.wait_for_timeout(200)
    check(json.loads(r.stored(CATALOG_KEY)) == json.loads(seeded), 'showing it in English writes nothing')
    r.close()


CREATED_CONTENT = 'created content'


def scripted_catalog(b, lang):
    """The same actions in a German and an English browser; returns the stored catalog."""
    r = Run(b, {SETTINGS_KEY: {'geminiApiKey': GEMINI_KEY}}, locale=LOCALES[lang])
    pg = r.pg
    pg.click('#empty-demo-btn')
    pg.click('#btn-add-media')
    pg.fill('#field-artist', 'Same Artist')
    pg.fill('#field-title', 'Same Album')
    pg.click('#btn-save-media')
    pg.wait_for_function("!document.getElementById('media-modal').open")
    pg.click('#btn-manage-sortings')
    pg.fill('#sort-name', 'R1')
    pg.select_option('#sort-group-by', 'genre')
    pg.select_option('#sort-c1-field', 'year')
    pg.click('#custom-sort-form button[type="submit"]')
    r.close_dialog('sort-modal')
    pg.click('#btn-ai-sort')
    pg.click('#ai-presets .chip >> nth=0')
    pg.click('#btn-run-ai-sort')
    pg.wait_for_function("!document.getElementById('ai-sort-preview').hidden")
    pg.click('#btn-save-ai-sort')
    pg.click('#btn-ai-sort')
    pg.click('#btn-apply-ai-to-shelf')
    pg.click('#btn-edit-shelf')
    # A grouping that does not depend on created content (genre groups would be ordered by the
    # demo's genre names, which differ).
    pg.select_option('#adopt-sorting-select', 'builtin-artist')
    pg.click('#btn-adopt-sorting')
    r.close_dialog('shelf-modal')
    pg.wait_for_timeout(200)
    stored = json.loads(r.stored(CATALOG_KEY))
    r.close()
    return stored


def neutral(catalog):
    """The stored catalog without IDs, times and the content the app creates in its language."""
    c = json.loads(re.sub(r'[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}', '<UUID>', json.dumps(catalog)))
    c['updatedAt'] = None
    for i in c['items']:
        i['addedAt'] = i['updatedAt'] = None
        i['notes'] = i['tags'] = CREATED_CONTENT  # demo notes and tags
        if i['id'] == 'demo-3' or i['artist'] == 'Same Artist':
            i['genre'] = CREATED_CONTENT  # demo genre, the empty-genre fill
    for sec in c['shelf']['sections']:
        sec['name'] = CREATED_CONTENT
    for s in c['sortings']:
        if s['type'] == 'ai':
            s['createdAt'] = None
            s['name'] = s['description'] = s['prompt'] = CREATED_CONTENT
            for g in s['groups']:
                g['title'] = g['rationale'] = CREATED_CONTENT
    return c


def scenario_same_actions(b):
    print('7. the same actions in both languages store the same catalog apart from the content the app creates')
    de_catalog, en_catalog = scripted_catalog(b, 'de'), scripted_catalog(b, 'en')
    check(neutral(de_catalog) == neutral(en_catalog), 'equal stored catalogs after normalization')
    if neutral(de_catalog) != neutral(en_catalog):
        print('\n'.join(difflib.unified_diff(json.dumps(neutral(de_catalog), indent=1, ensure_ascii=False).splitlines(),
                                             json.dumps(neutral(en_catalog), indent=1, ensure_ascii=False).splitlines(),
                                             'de', 'en', lineterm='')))
    new = lambda c: next(i for i in c['items'] if i['artist'] == 'Same Artist')
    check((new(de_catalog)['genre'], new(en_catalog)['genre']) == ('Sonstiges', 'Other'),
          'an empty genre is stored as "Sonstiges" / "Other"')
    rules = lambda c: next(s for s in c['sortings'] if s['name'] == 'R1')
    check(rules(de_catalog)['description'] == '' == rules(en_catalog)['description'], 'a new rule sorting stores no description')
    check([s['name'] for s in de_catalog['shelf']['sections']] != [s['name'] for s in en_catalog['shelf']['sections']],
          'shelf sections are created in the app language')
    check(all('language' not in c for c in (de_catalog, en_catalog)), 'the catalog carries no language')
    english_prompts = [p for p in gemini_prompts if p.startswith('You are')]
    check(len(english_prompts) >= 1, 'the English run sends an English sorting prompt')


def scenario_dialogs_after_switch(b):
    print('8. every dialog and the conflict texts after a switch')
    f = fixtures('en')
    r = Run(b, {SETTINGS_KEY: {**LINKED, 'lastRemoteModifiedTime': M0, 'lastSyncedLocalUpdatedAt': L0, 'geminiApiKey': GEMINI_KEY},
                TOKEN_KEY: VALID_TOKEN, CATALOG_KEY: f['LOCAL_TWO']}, FakeDrive(f['REMOTE_THREE']), locale='de-DE')
    pg = r.pg
    pg.click('#btn-sync-status')
    pg.wait_for_function("document.getElementById('conflict-modal').open")
    pg.keyboard.press('Escape')
    pg.click('#btn-open-settings')
    before = export_json(r)
    r.requests.clear()
    switch_language(r, 'en')
    check(r.requests == [], f'Drive linked, valid token, conflict pending: the switch sends no request ({r.requests[:3]})')
    check(export_json(r) == before, 'the catalog in memory is unchanged (updatedAt, revision, content)')
    r.close_dialog('settings-modal')
    reason = pg.evaluate("document.getElementById('conflict-reason').textContent")
    summary = ' '.join(pg.evaluate("document.getElementById('conflict-summary').innerText").split())
    check(reason == 'The file catalog.json on Google Drive was changed on another device since the last sync.',
          f'the shown conflict\'s reason in English: {reason}')
    check(summary.startswith('Local: 2 items (as of ') and 'Google Drive: 3 items' in summary, f'conflict summary in English: {summary!r}')
    check(pg.evaluate("document.getElementById('sync-status-label').textContent") == 'Needs review', 'badge "Needs review"')
    opened = []

    def look(name, dialog_id):
        lines = visible_dialog_text(pg, dialog_id)
        bad = [f'{line} ("{german_in(line)}")' for line in lines if german_in(line)]
        check(not bad, f'{name}: no German {bad[:3]}')
        opened.append(name)

    pg.click('#btn-sync-status')
    pg.wait_for_function("document.getElementById('conflict-modal').open")
    look('conflict dialog', 'conflict-modal')
    pg.keyboard.press('Escape')
    pg.click('#btn-add-media')
    look('new item', 'media-modal')
    pg.set_input_files('#media-photo-input', files=[{'name': 'cover.png', 'mimeType': 'image/png', 'buffer': png()}])
    pg.wait_for_function("!document.getElementById('btn-ai-analyze').disabled")
    pg.click('#btn-ai-analyze')
    pg.wait_for_function("document.getElementById('media-ai-status').textContent.includes('confidence')")
    look('photo recognized', 'media-modal')
    check('Recognized (confidence: high)' in pg.evaluate("document.getElementById('media-ai-status').textContent"),
          'confidence shown in English')
    check(gemini_prompts[-1].startswith('You are a music archivist.') and '"Rock"' in gemini_prompts[-1],
          'the photo prompt is English and lists the collection\'s genres')
    r.close_dialog('media-modal')
    pg.click('.media-card[data-item-id="i1"]')
    pg.wait_for_function("document.getElementById('media-modal').open")
    look('edit item', 'media-modal')
    r.close_dialog('media-modal')
    pg.click('#btn-edit-shelf')
    look('shelf editor', 'shelf-modal')
    r.close_dialog('shelf-modal')
    pg.click('#btn-manage-sortings')
    look('sortings', 'sort-modal')
    r.close_dialog('sort-modal')
    pg.click('#btn-ai-sort')
    pg.click('#btn-run-ai-sort')
    pg.wait_for_function("!document.getElementById('ai-sort-preview').hidden")
    look('AI sorting', 'ai-sort-modal')
    pg.keyboard.press('Escape')
    pg.click('#btn-open-settings')
    look('settings', 'settings-modal')
    pg.click('#btn-help-gemini')
    pg.click('#help-modal details summary')
    look('help: Gemini', 'help-modal')
    r.close_dialog('help-modal')
    pg.click('#btn-help-client-id')
    look('help: Client ID', 'help-modal')
    r.close()


def scenario_switch_after_init_push(b):
    print('10. a fresh device whose empty catalog was uploaded keeps its sections on a switch')
    d = FakeDrive(None, folders=False)
    r = Run(b, {SETTINGS_KEY: {'googleClientId': CLIENT_ID, 'autoSync': False}}, d, locale='de-DE')
    pg = r.pg
    pg.click('#empty-drive-btn')
    pg.wait_for_function("window.__rec.toasts.some((t) => t.includes('catalog.json'))")
    check(d.uploads == 1 and r.stored(CATALOG_KEY) is None, 'the empty catalog was uploaded, not stored locally')
    uploaded = [s['name'] for s in d.catalog['shelf']['sections']]
    pg.click('#btn-open-settings')
    r.requests.clear()
    switch_language(r, 'en')
    check(r.requests == [], f'the switch sends no request ({r.requests[:3]})')
    r.close_dialog('settings-modal')
    check(shelf_section_names(pg) == uploaded == ['Fach 1 – Vinyl', 'Fach 2 – CDs'],
          'the uploaded sections keep their names in memory')
    r.close()


def scenario_switch_during_init_push(b):
    print('12. a switch while the first upload is in flight (answered or its answer lost) renames nothing')
    for lose in (False, True):
        variant = 'answer lost' if lose else 'answered'
        d = FakeDrive(None, folders=False)
        d.hold_uploads = True
        r = Run(b, {SETTINGS_KEY: {'googleClientId': CLIENT_ID, 'autoSync': False}}, d, locale='de-DE')
        pg = r.pg
        pg.click('#empty-drive-btn')
        for _ in range(100):
            if d.held:
                break
            pg.wait_for_timeout(25)
        check(len(d.held) == 1, f'{variant}: the first upload is held')
        pg.click('#btn-open-settings')
        r.requests.clear()
        switch_language(r, 'en')
        check(r.requests == [], f'{variant}: the switch sends no request')
        r.close_dialog('settings-modal')
        d.hold_uploads = False
        d.release(lose_answer=lose)
        pg.wait_for_function("!['Syncing…', 'Checking Drive…'].includes(document.getElementById('sync-status-label').textContent)")
        pg.click('#btn-sync-status')  # the next sync: adopts or confirms, never uploads again
        pg.wait_for_function("window.__rec.toasts.some((t) => t.includes('Already up to date'))")
        sections = ['Fach 1 – Vinyl', 'Fach 2 – CDs']
        check(shelf_section_names(pg) == sections, f'{variant}: the local sections keep their names')
        check([s['name'] for s in d.catalog['shelf']['sections']] == sections and d.uploads == 1,
              f'{variant}: Drive holds the same sections, no second upload ({d.uploads})')
        r.close()


def scenario_phone_width(b):
    print('11. 360 px: header (every badge label) and the shelf editor fit in both languages')
    labels = {'de': ['Lokal', 'Drive aktiv', 'Drive getrennt', 'Neu verbinden', 'Verbinde…', 'Prüfe Drive…',
                     'Synchronisiere…', 'Synchronisiert', 'Abgleich nötig', 'Offline', 'Sync-Fehler'],
              'en': ['Local', 'Drive active', 'Drive off', 'Reconnect', 'Connecting…', 'Checking Drive…', 'Syncing…',
                     'Synced', 'Needs review', 'Offline', 'Sync error']}
    for lang, names in labels.items():
        r = Run(b, lang=lang, viewport={'width': 360, 'height': 740})
        pg = r.pg
        pg.click('#empty-demo-btn')
        widest = 0
        for label in names:
            pg.evaluate(f"document.getElementById('sync-status-label').textContent = {json.dumps(label)}")
            widest = max(widest, pg.evaluate("""() => Math.max(document.querySelector('.header-inner').scrollWidth,
              document.documentElement.scrollWidth, document.getElementById('btn-open-settings').getBoundingClientRect().right)"""))
        check(widest <= 360, f'{lang}: header fits 360 px with every badge label ({widest})')
        pg.click('#btn-edit-shelf')
        overflow = pg.evaluate("""() => { const edge = document.getElementById('shelf-modal').getBoundingClientRect().right;
          return [...document.querySelectorAll('#shelf-modal select')].filter((s) => s.checkVisibility() && s.getBoundingClientRect().right > edge + 0.5).length; }""")
        check(overflow == 0, f'{lang}: the shelf editor\'s menus stay inside the dialog ({overflow} outside)')
        r.close()


def scenario_help_after_switch(b):
    print('9. the help guides after a switch (35–35c)')
    r = Run(b, {}, preset='123456-fake.apps.googleusercontent.com', locale='de-DE')
    pg = r.pg
    pg.click('#btn-open-settings')
    switch_language(r, 'en')
    for button, section, title in [('#btn-help-gemini', 'help-gemini', 'Create a Gemini API key'),
                                   ('#btn-help-client-id', 'help-client-id', 'Set up Google Drive (Client ID)')]:
        pg.click(button)
        info = pg.evaluate("""(section) => {
          const d = document.getElementById('help-modal');
          const title = document.getElementById(d.getAttribute('aria-labelledby'));
          return {
            title: title.textContent, shown: !document.getElementById(section).hidden,
            origins: [...d.querySelectorAll('.help-origin')].map((e) => e.textContent),
            redirects: [...document.getElementById(section).querySelectorAll('.help-redirect-uri')].map((e) => e.textContent),
            links: [...d.querySelectorAll('a')].map((a) => [a.protocol, a.target, a.rel]),
            preset: !document.getElementById('help-client-id-preset').hidden,
            connect: document.getElementById('help-client-id-preset-connect')?.textContent,
            connectShown: !document.getElementById('help-client-id-preset-connect').hidden,
            requests: 0
          };
        }""", section)
        check(info['title'] == title and info['shown'], f'{section}: English title "{info["title"]}"')
        check(info['origins'] and all(o == base for o in info['origins']), f'{section}: website entries filled after the switch')
        check(all(l == ['https:', '_blank', 'noopener noreferrer'] for l in info['links']), f'{section}: links https, new tab, noopener')
        if section == 'help-client-id':
            check(info['redirects'] == [f'{base}/'], f'{section}: redirect URI filled after the switch ({info["redirects"]})')
            check(info['preset'] and info['connect'] == ' Tap “Connect with Google”.' and info['connectShown'],
                  'preset note in English with its connect step')
        r.requests.clear()
        pg.keyboard.press('Escape')
        pg.wait_for_timeout(100)
        check(not pg.evaluate("document.getElementById('help-modal').open") and pg.evaluate("document.getElementById('settings-modal').open"),
              f'{section}: Escape closes only the help')
        check(pg.evaluate('document.activeElement.id') == button[1:], f'{section}: focus back on the "?" button')
        check(r.requests == [], f'{section}: no request')
    r.close()


try:
    with sync_playwright() as p:
        launch = {'args': ['--no-proxy-server']}
        if os.path.exists(CHROME):
            launch['executable_path'] = CHROME
        b = p.chromium.launch(**launch)
        for lang in ('de', 'en'):
            main_walk(b, lang)
            drive_walk(b, lang)
        leftovers = german_leftovers(RESULTS['en'])
        for line in leftovers[:20]:
            print('  German in English mode:', line)
        check(not leftovers, f'no German left in English mode ({len(leftovers)} found)')
        scenario_first_start(b)
        scenario_switch(b)
        scenario_german_catalog_in_english(b)
        scenario_same_actions(b)
        scenario_dialogs_after_switch(b)
        scenario_help_after_switch(b)
        scenario_switch_after_init_push(b)
        scenario_switch_during_init_push(b)
        scenario_phone_width(b)
        b.close()
except Exception as exc:
    failures.append(f'exception: {exc}')
    print('FAILED:', exc)
finally:
    srv.shutdown()


def compare(lang):
    results = RESULTS[lang]
    text = json.dumps(results, ensure_ascii=False, indent=1) + '\n'
    if WRITE:
        with open(BASELINES[lang], 'w', encoding='utf-8', newline='') as fh:
            fh.write(text)
        print('baseline written:', BASELINES[lang])
        return
    if not os.path.exists(BASELINES[lang]):
        failures.append(f'{lang}: no baseline {BASELINES[lang]} (write it with --write-baseline)')
        return
    with open(BASELINES[lang], encoding='utf-8', newline='') as fh:
        expected = fh.read()
    if text == expected:
        return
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
            failures.append(f'{lang}: differs from the baseline at entry {i} ({(a or c)["step"]})')
            print('\n'.join(difflib.unified_diff(lines(a), lines(c), f'baseline.{lang}', 'now', lineterm='')))
            return
    failures.append(f'{lang}: differs from the baseline (formatting)')


if not failures and not errors:
    for lang in ('de', 'en'):
        compare(lang)

for e in errors:
    print(e)
for f in failures:
    print('FAIL:', f)
ok = not failures and not errors
print('E2E', 'PASS' if ok else 'FAIL')
sys.exit(0 if ok else 1)
