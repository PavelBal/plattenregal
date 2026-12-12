import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';

import {
  LocalStorageAdapter,
  DEFAULT_SETTINGS,
  DEFAULT_GOOGLE_CLIENT_ID,
  effectiveGoogleClientId,
  googleClientIdSource
} from '../js/storage/storage-interface.js';
import { DEFAULT_GEMINI_MODEL } from '../js/services/gemini-service.js';
import { configCodePayload, configImportPatch, parseConfigCode, encodeConfigCode } from '../js/ui/settings-modal.js';

const SETTINGS_KEY = 'plattenregal_settings_v1';

// The modules read localStorage only when called, so the stub can follow the imports.
const store = new Map();
globalThis.localStorage = {
  getItem: (k) => (store.has(k) ? store.get(k) : null),
  setItem: (k, v) => { store.set(k, String(v)); },
  removeItem: (k) => { store.delete(k); }
};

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

test('googleClientIdSource: entered, preset or none (whitespace counts as none)', () => {
  assert.equal(googleClientIdSource({ googleClientId: FAKE_ENTERED }, FAKE_PRESET), 'entered');
  assert.equal(googleClientIdSource({ googleClientId: FAKE_ENTERED }, ''), 'entered');
  assert.equal(googleClientIdSource({ googleClientId: ' ' }, FAKE_PRESET), 'preset');
  assert.equal(googleClientIdSource({}, ` ${FAKE_PRESET} `), 'preset');
  assert.equal(googleClientIdSource({ googleClientId: ' ' }, '  '), null);
  assert.equal(googleClientIdSource(null, ''), null);
});

test('a Konfig-Code without a Client ID keeps the Client ID entered on this device', () => {
  const parsed = parseConfigCode(encodeConfigCode({ googleClientId: '', geminiApiKey: 'k-2', geminiModel: 'gemini-3.6-flash' }));
  assert.equal(parsed.ok, true);
  const patch = configImportPatch(parsed.config);
  assert.ok(!('googleClientId' in patch), `no Client ID in the patch (${JSON.stringify(patch)})`);
  assert.deepEqual(patch, { geminiApiKey: 'k-2', geminiModel: 'gemini-3.6-flash' });
  const settings = { ...DEFAULT_SETTINGS, googleClientId: FAKE_ENTERED, ...patch };
  assert.equal(settings.googleClientId, FAKE_ENTERED);
});

test('a Konfig-Code with a Client ID replaces the entered one', () => {
  const patch = configImportPatch({ googleClientId: FAKE_ENTERED, geminiApiKey: '', geminiModel: DEFAULT_GEMINI_MODEL });
  assert.equal(patch.googleClientId, FAKE_ENTERED);
});

// --- Language (issue #24): per device, only an explicit choice is stored ---

test('the language setting is null by default and only de or en are loaded', () => {
  assert.equal(DEFAULT_SETTINGS.language, null);
  assert.equal(loadWith(undefined).language, null);
  assert.equal(loadWith({ language: 'en' }).language, 'en');
  assert.equal(loadWith({ language: 'de' }).language, 'de');
  for (const odd of ['fr', 'EN', '', 7, { x: 1 }]) assert.equal(loadWith({ language: odd }).language, null, JSON.stringify(odd));
});

test('the Konfig-Code carries no language, and importing one keeps this device\'s language', () => {
  const settings = { ...DEFAULT_SETTINGS, googleClientId: FAKE_ENTERED, geminiApiKey: 'k-1', language: 'en' };
  const payload = configCodePayload(settings);
  assert.equal('language' in payload, false);
  const parsed = parseConfigCode(encodeConfigCode({ ...payload, language: 'de' }));
  assert.equal(parsed.ok, true);
  assert.equal('language' in parsed.config, false);
  assert.equal('language' in configImportPatch(parsed.config), false);
});

test('hasStoredCatalog() tells whether this device ever saved a catalog', () => {
  const adapter = new LocalStorageAdapter();
  assert.equal(adapter.hasStoredCatalog(), false);
  store.set('plattenregal_catalog_v2', '{"items":[]}');
  assert.equal(adapter.hasStoredCatalog(), true);
});

// --- Automatic reconnect by redirect (issue #30): the marker is device-local ---

test('the automatic reconnect marker is null by default and kept as stored', () => {
  assert.equal(DEFAULT_SETTINGS.driveAutoReconnect, null);
  assert.equal(loadWith(undefined).driveAutoReconnect, null);
  assert.equal(loadWith({ autoSync: true }).driveAutoReconnect, null, 'settings from older versions: not armed');
  const marker = { clientKey: 'c0123abcd', blocked: false, strikes: 1, lastTripAt: 5, pending: { state: 'ab', startedAt: 5 } };
  assert.deepEqual(loadWith({ driveAutoReconnect: marker }).driveAutoReconnect, marker);
});

test('the Konfig-Code carries no automatic reconnect marker, and importing one keeps this device\'s', () => {
  const marker = { clientKey: 'c0123abcd', blocked: false, strikes: 0, lastTripAt: 0, pending: { state: 'cd', startedAt: 1 } };
  const settings = { ...DEFAULT_SETTINGS, googleClientId: FAKE_ENTERED, geminiApiKey: 'k-1', driveAutoReconnect: marker };
  const payload = configCodePayload(settings);
  assert.equal('driveAutoReconnect' in payload, false);
  assert.ok(!JSON.stringify(payload).includes('pending'), 'no pending trip in the code');
  const parsed = parseConfigCode(encodeConfigCode({ ...payload, driveAutoReconnect: marker }));
  assert.equal(parsed.ok, true);
  assert.equal('driveAutoReconnect' in parsed.config, false);
  assert.equal('driveAutoReconnect' in configImportPatch(parsed.config), false);
});
