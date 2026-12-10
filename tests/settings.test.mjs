import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';

const SETTINGS_KEY = 'plattenregal_settings_v1';

const store = new Map();
globalThis.localStorage = {
  getItem: (k) => (store.has(k) ? store.get(k) : null),
  setItem: (k, v) => { store.set(k, String(v)); },
  removeItem: (k) => { store.delete(k); }
};

const { LocalStorageAdapter, DEFAULT_SETTINGS } = await import('../js/storage/storage-interface.js');
const { DEFAULT_GEMINI_MODEL } = await import('../js/services/gemini-service.js');

beforeEach(() => store.clear());

function loadWith(saved) {
  if (saved !== undefined) store.set(SETTINGS_KEY, JSON.stringify(saved));
  return new LocalStorageAdapter().loadSettings();
}

test('the default settings use the current default model', () => {
  assert.equal(DEFAULT_SETTINGS.geminiModel, DEFAULT_GEMINI_MODEL);
  assert.equal(loadWith(undefined).geminiModel, DEFAULT_GEMINI_MODEL);
});

test('a saved gemini-2.5-flash is loaded as the current default, other settings unchanged', () => {
  const s = loadWith({ geminiModel: 'gemini-2.5-flash', geminiApiKey: 'k', autoSync: false });
  assert.equal(s.geminiModel, DEFAULT_GEMINI_MODEL);
  assert.equal(s.geminiApiKey, 'k');
  assert.equal(s.autoSync, false);
});

test('a model the user chose is kept', () => {
  assert.equal(loadWith({ geminiModel: 'gemini-3.6-flash' }).geminiModel, 'gemini-3.6-flash');
});

test('saved settings without a model, or with an empty one, get the default', () => {
  assert.equal(loadWith({ geminiApiKey: 'k' }).geminiModel, DEFAULT_GEMINI_MODEL);
  assert.equal(loadWith({ geminiModel: '' }).geminiModel, DEFAULT_GEMINI_MODEL);
});

test('the migration does not write to localStorage by itself', () => {
  loadWith({ geminiModel: 'gemini-2.5-flash' });
  assert.equal(JSON.parse(store.get(SETTINGS_KEY)).geminiModel, 'gemini-2.5-flash');
});

// --- Preset OAuth Client ID (issue #19) ---
const storageModule = await import('../js/storage/storage-interface.js');
const { effectiveGoogleClientId, DEFAULT_GOOGLE_CLIENT_ID } = storageModule;
const { configCodePayload } = await import('../js/ui/settings-modal.js');
const fs = await import('node:fs');
const path = await import('node:path');
const { fileURLToPath } = await import('node:url');

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const FAKE_PRESET = 'preset-000000000000-fake.apps.googleusercontent.com';
const FAKE_ENTERED = 'entered-111111111111-fake.apps.googleusercontent.com';

test('effectiveGoogleClientId: an entered Client ID wins over the preset', () => {
  assert.equal(effectiveGoogleClientId({ googleClientId: FAKE_ENTERED }, FAKE_PRESET), FAKE_ENTERED);
});

test('effectiveGoogleClientId: without an entered Client ID the preset is used', () => {
  assert.equal(effectiveGoogleClientId({ googleClientId: '' }, FAKE_PRESET), FAKE_PRESET);
  assert.equal(effectiveGoogleClientId({}, FAKE_PRESET), FAKE_PRESET);
  assert.equal(effectiveGoogleClientId(null, FAKE_PRESET), FAKE_PRESET);
  assert.equal(effectiveGoogleClientId({ googleClientId: '   ' }, FAKE_PRESET), FAKE_PRESET);
});

test('effectiveGoogleClientId: both values are trimmed; none gives an empty string', () => {
  assert.equal(effectiveGoogleClientId({ googleClientId: `  ${FAKE_ENTERED}\n` }, FAKE_PRESET), FAKE_ENTERED);
  assert.equal(effectiveGoogleClientId({ googleClientId: '' }, `  ${FAKE_PRESET} `), FAKE_PRESET);
  assert.equal(effectiveGoogleClientId({ googleClientId: '' }, ''), '');
  assert.equal(effectiveGoogleClientId({ googleClientId: undefined }, undefined), DEFAULT_GOOGLE_CLIENT_ID.trim());
});

test('effectiveGoogleClientId defaults to the shipped preset', () => {
  assert.equal(effectiveGoogleClientId({ googleClientId: '' }), DEFAULT_GOOGLE_CLIENT_ID.trim());
  assert.equal(effectiveGoogleClientId({ googleClientId: FAKE_ENTERED }), FAKE_ENTERED);
});

test('the preset is never part of the default or loaded settings', () => {
  assert.equal(DEFAULT_SETTINGS.googleClientId, '');
  assert.equal(loadWith(undefined).googleClientId, '');
  assert.equal(loadWith({ geminiApiKey: 'k' }).googleClientId, '');
  if (DEFAULT_GOOGLE_CLIENT_ID) {
    assert.ok(!JSON.stringify(DEFAULT_SETTINGS).includes(DEFAULT_GOOGLE_CLIENT_ID));
  }
});

test('the Konfig-Code payload carries only the entered Client ID, never the preset', () => {
  const payload = configCodePayload({ ...DEFAULT_SETTINGS, geminiApiKey: 'k-1', theme: 'light', driveAccountHint: 'user@example.com' });
  assert.deepEqual(payload, { googleClientId: '', geminiApiKey: 'k-1', geminiModel: DEFAULT_GEMINI_MODEL });
  assert.equal(configCodePayload({ ...DEFAULT_SETTINGS, googleClientId: FAKE_ENTERED }).googleClientId, FAKE_ENTERED);
});

test('repository guard: the shipped preset is empty or a public OAuth Web Client ID', () => {
  assert.equal(typeof DEFAULT_GOOGLE_CLIENT_ID, 'string');
  assert.ok(
    DEFAULT_GOOGLE_CLIENT_ID === '' || /^[0-9]+-[a-z0-9]+\.apps\.googleusercontent\.com$/.test(DEFAULT_GOOGLE_CLIENT_ID),
    `DEFAULT_GOOGLE_CLIENT_ID must be '' or end with .apps.googleusercontent.com (${DEFAULT_GOOGLE_CLIENT_ID})`
  );
});

test('repository guard: no API key, client secret or access token in the app files', () => {
  const files = ['index.html', 'sw.js'];
  const walk = (dir) => fs.readdirSync(path.join(REPO_ROOT, dir), { withFileTypes: true }).forEach((e) => {
    const rel = path.join(dir, e.name);
    if (e.isDirectory()) walk(rel);
    else if (e.name.endsWith('.js')) files.push(rel);
  });
  walk('js');
  assert.ok(files.length > 10, `app files found (${files.length})`);
  const patterns = [/AIza[0-9A-Za-z_-]{35}/, /GOCSPX-/, /ya29\.[0-9A-Za-z_-]+/];
  for (const file of files) {
    const src = fs.readFileSync(path.join(REPO_ROOT, file), 'utf8');
    for (const pattern of patterns) assert.ok(!pattern.test(src), `${file} matches ${pattern}`);
  }
});
