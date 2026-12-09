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
