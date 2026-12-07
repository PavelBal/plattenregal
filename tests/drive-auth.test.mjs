// Unit tests for the Google Drive auth handling in js/storage/google-drive-adapter.js.
// Run from the repo root: node --test tests/
// Browser globals (localStorage, sessionStorage, window.google, fetch) are stubbed per test.
import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { GoogleDriveAdapter } from '../js/storage/google-drive-adapter.js';

const TOKEN_KEY = 'plattenregal_gdrive_token';

class MemoryStorage {
  constructor() { this.map = new Map(); }
  getItem(k) { return this.map.has(k) ? this.map.get(k) : null; }
  setItem(k, v) { this.map.set(k, String(v)); }
  removeItem(k) { this.map.delete(k); }
  clear() { this.map.clear(); }
}

let gis;
let fetchCalls;
let fetchImpl;

function installGis({ response = { access_token: 'tok-new', expires_in: 3599 } } = {}) {
  gis = { init: [], requests: [], revoked: [] };
  globalThis.window = {
    google: {
      accounts: {
        oauth2: {
          initTokenClient(config) {
            gis.init.push(config);
            return {
              requestAccessToken(overrides) {
                gis.requests.push(overrides);
                queueMicrotask(() => config.callback(response));
              }
            };
          },
          revoke(token, done) {
            gis.revoked.push(token);
            if (done) done();
          }
        }
      }
    }
  };
}

function seedToken(storage, { accessToken = 'tok-stored', expiresAt = Date.now() + 3600 * 1000 } = {}) {
  storage.setItem(TOKEN_KEY, JSON.stringify({ accessToken, expiresAt }));
}

beforeEach(() => {
  globalThis.localStorage = new MemoryStorage();
  globalThis.sessionStorage = new MemoryStorage();
  installGis();
  fetchCalls = [];
  fetchImpl = async () => new Response('{}', { status: 200 });
  globalThis.fetch = async (url, options = {}) => {
    fetchCalls.push({ url: String(url), options });
    return fetchImpl(url, options);
  };
});

test('signIn() defaults to prompt "" and passes login_hint when known', async () => {
  const adapter = new GoogleDriveAdapter();
  adapter.init('client-123');
  await adapter.signIn({ loginHint: 'user@example.com' });

  assert.equal(gis.requests.length, 1);
  assert.equal(gis.requests[0].prompt, '');
  assert.equal(gis.requests[0].login_hint, 'user@example.com');
  assert.equal(gis.init[0].client_id, 'client-123');
  assert.equal(gis.init[0].login_hint, 'user@example.com');
  assert.ok(adapter.isConnected());
});

test('signIn() without a hint sends no login_hint; an explicit prompt is passed through', async () => {
  const adapter = new GoogleDriveAdapter();
  adapter.init('client-123');
  await adapter.signIn({ prompt: 'select_account' });

  assert.equal(gis.requests[0].prompt, 'select_account');
  assert.equal('login_hint' in gis.requests[0], false);
  assert.equal('login_hint' in gis.init[0], false);
});

test('token is stored in localStorage and restored by a new adapter (relaunch)', async () => {
  const first = new GoogleDriveAdapter();
  first.init('client-123');
  await first.signIn();

  const stored = JSON.parse(localStorage.getItem(TOKEN_KEY));
  assert.equal(stored.accessToken, 'tok-new');
  assert.ok(stored.expiresAt > Date.now());
  assert.equal(sessionStorage.getItem(TOKEN_KEY), null);

  const second = new GoogleDriveAdapter();
  assert.ok(second.isConnected());
  assert.equal(second.accessToken, 'tok-new');
});

test('an expired token in localStorage is dropped at startup', () => {
  seedToken(localStorage, { expiresAt: Date.now() - 1000 });
  const adapter = new GoogleDriveAdapter();
  assert.equal(adapter.isConnected(), false);
  assert.equal(localStorage.getItem(TOKEN_KEY), null);
});

test('a token about to expire (under 30 s left) is dropped at startup', () => {
  seedToken(localStorage, { expiresAt: Date.now() + 10 * 1000 });
  const adapter = new GoogleDriveAdapter();
  assert.equal(adapter.isConnected(), false);
  assert.equal(localStorage.getItem(TOKEN_KEY), null);
});

test('a malformed token entry is dropped without throwing', () => {
  localStorage.setItem(TOKEN_KEY, '{not json');
  const adapter = new GoogleDriveAdapter();
  assert.equal(adapter.isConnected(), false);
  assert.equal(localStorage.getItem(TOKEN_KEY), null);
});

test('a valid legacy sessionStorage token is moved to localStorage', () => {
  seedToken(sessionStorage, { accessToken: 'tok-legacy' });
  const adapter = new GoogleDriveAdapter();
  assert.ok(adapter.isConnected());
  assert.equal(sessionStorage.getItem(TOKEN_KEY), null);
  assert.equal(JSON.parse(localStorage.getItem(TOKEN_KEY)).accessToken, 'tok-legacy');
});

test('an expired legacy sessionStorage token is removed and not migrated', () => {
  seedToken(sessionStorage, { accessToken: 'tok-legacy', expiresAt: Date.now() - 1000 });
  const adapter = new GoogleDriveAdapter();
  assert.equal(adapter.isConnected(), false);
  assert.equal(sessionStorage.getItem(TOKEN_KEY), null);
  assert.equal(localStorage.getItem(TOKEN_KEY), null);
});

test('a legacy sessionStorage token never overrides a localStorage token', () => {
  seedToken(localStorage, { accessToken: 'tok-local' });
  seedToken(sessionStorage, { accessToken: 'tok-legacy' });
  const adapter = new GoogleDriveAdapter();
  assert.equal(adapter.accessToken, 'tok-local');
  assert.equal(sessionStorage.getItem(TOKEN_KEY), null);
});

test('signOut() clears the token from all storages and revokes it', () => {
  seedToken(localStorage, { accessToken: 'tok-stored' });
  sessionStorage.setItem(TOKEN_KEY, 'leftover');
  const adapter = new GoogleDriveAdapter();
  assert.ok(adapter.isConnected());
  sessionStorage.setItem(TOKEN_KEY, 'leftover');

  adapter.signOut();

  assert.equal(adapter.isConnected(), false);
  assert.equal(localStorage.getItem(TOKEN_KEY), null);
  assert.equal(sessionStorage.getItem(TOKEN_KEY), null);
  assert.deepEqual(gis.revoked, ['tok-stored']);
});

test('a 401 from Drive clears the stored token and reports AUTH_EXPIRED', async () => {
  seedToken(localStorage, { accessToken: 'tok-stored' });
  const adapter = new GoogleDriveAdapter();
  assert.ok(adapter.isConnected());
  fetchImpl = async () => new Response('unauthorized', { status: 401 });

  await assert.rejects(() => adapter.getFileMetadata('file-1'), { message: 'AUTH_EXPIRED' });

  assert.equal(fetchCalls.length, 1);
  assert.equal(fetchCalls[0].options.headers.get('Authorization'), 'Bearer tok-stored');
  assert.equal(adapter.isConnected(), false);
  assert.equal(localStorage.getItem(TOKEN_KEY), null);
});

test('getAccountEmail() returns the Drive account email', async () => {
  seedToken(localStorage);
  const adapter = new GoogleDriveAdapter();
  fetchImpl = async () => new Response(JSON.stringify({ user: { emailAddress: 'user@example.com' } }), { status: 200 });

  assert.equal(await adapter.getAccountEmail(), 'user@example.com');
  assert.match(fetchCalls[0].url, /\/drive\/v3\/about\?fields=user\(emailAddress\)$/);
});

test('getAccountEmail() returns "" on HTTP errors, network errors, odd payloads or without a token', async () => {
  seedToken(localStorage);
  const adapter = new GoogleDriveAdapter();

  fetchImpl = async () => new Response('forbidden', { status: 403 });
  assert.equal(await adapter.getAccountEmail(), '');

  fetchImpl = async () => { throw new TypeError('Failed to fetch'); };
  assert.equal(await adapter.getAccountEmail(), '');

  fetchImpl = async () => new Response(JSON.stringify({ user: {} }), { status: 200 });
  assert.equal(await adapter.getAccountEmail(), '');

  const disconnected = new GoogleDriveAdapter();
  disconnected.signOut();
  assert.equal(await disconnected.getAccountEmail(), '');
});

test('the token never ends up in the settings or catalog keys', async () => {
  const adapter = new GoogleDriveAdapter();
  adapter.init('client-123');
  await adapter.signIn({ loginHint: 'user@example.com' });
  const keys = [...localStorage.map.keys()];
  assert.deepEqual(keys, [TOKEN_KEY]);
});
