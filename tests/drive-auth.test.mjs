// Unit tests for the Google Drive auth handling in js/storage/google-drive-adapter.js.
// Run from the repo root: node --test tests/*.test.mjs
// Browser globals (localStorage, sessionStorage, window.google, fetch) are stubbed per test.
import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { DRIVE_SCOPE, GoogleDriveAdapter, SyncConflictError } from '../js/storage/google-drive-adapter.js';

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

function installGis({ response = { access_token: 'tok-new', expires_in: '3599' } } = {}) {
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
  assert.ok(adapter.isConnected());
  // expires_in arrives as a string from GIS
  assert.ok(adapter.tokenExpiresAt > Date.now() + 3000 * 1000);
});

test('signIn() without a hint sends no login_hint; an explicit prompt is passed through', async () => {
  const adapter = new GoogleDriveAdapter();
  adapter.init('client-123');
  await adapter.signIn({ prompt: 'select_account' });

  assert.equal(gis.requests[0].prompt, 'select_account');
  assert.equal('login_hint' in gis.requests[0], false);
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

test('tokenExpiresAtMs() is the expiry of a valid token, 0 without one', async () => {
  const expiresAt = Date.now() + 3600 * 1000;
  seedToken(localStorage, { expiresAt });
  const restored = new GoogleDriveAdapter();
  assert.equal(restored.tokenExpiresAtMs(), expiresAt);
  restored.signOut();
  assert.equal(restored.tokenExpiresAtMs(), 0);
  const fresh = new GoogleDriveAdapter();
  assert.equal(fresh.tokenExpiresAtMs(), 0);
  fresh.init('client-1');
  const before = Date.now();
  await fresh.signIn();
  assert.ok(fresh.tokenExpiresAtMs() > before + 3000 * 1000, `expiry of the granted token (${fresh.tokenExpiresAtMs()})`);
  fresh.accessToken = 'tok-new';
  fresh.tokenExpiresAt = Date.now() - 1;
  assert.equal(fresh.tokenExpiresAtMs(), 0, 'an expired token counts as none');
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

test('a legacy sessionStorage token is removed and not adopted', () => {
  seedToken(sessionStorage, { accessToken: 'tok-legacy' });
  const adapter = new GoogleDriveAdapter();
  assert.equal(adapter.isConnected(), false);
  assert.equal(sessionStorage.getItem(TOKEN_KEY), null);
  assert.equal(localStorage.getItem(TOKEN_KEY), null);
});

test('blocked storage does not throw and leaves the adapter disconnected', async () => {
  const blocked = { get() { throw new Error('SecurityError'); }, configurable: true };
  Object.defineProperty(globalThis, 'localStorage', blocked);
  Object.defineProperty(globalThis, 'sessionStorage', blocked);
  try {
    const adapter = new GoogleDriveAdapter();
    assert.equal(adapter.isConnected(), false);
    adapter.init('client-123');
    await adapter.signIn();
    assert.ok(adapter.isConnected());
    adapter.signOut();
    assert.equal(adapter.isConnected(), false);
  } finally {
    for (const name of ['localStorage', 'sessionStorage']) {
      Object.defineProperty(globalThis, name, { value: new MemoryStorage(), writable: true, configurable: true });
    }
  }
});

test('signOut() clears the stored token and revokes it', () => {
  seedToken(localStorage, { accessToken: 'tok-stored' });
  const adapter = new GoogleDriveAdapter();
  assert.ok(adapter.isConnected());

  adapter.signOut();

  assert.equal(adapter.isConnected(), false);
  assert.equal(localStorage.getItem(TOKEN_KEY), null);
  assert.deepEqual(gis.revoked, ['tok-stored']);
});

// --- Automatic reconnect by redirect (issue #30) ---

test('DRIVE_SCOPE is drive.file, the scope signIn() asks for', async () => {
  assert.equal(DRIVE_SCOPE, 'https://www.googleapis.com/auth/drive.file');
  const adapter = new GoogleDriveAdapter();
  adapter.init('client-123');
  await adapter.signIn();
  assert.equal(gis.init[0].scope, DRIVE_SCOPE);
});

test('adoptToken() holds a redirect token in memory; keepToken() stores it exactly like signIn() does', async () => {
  const viaPopup = new GoogleDriveAdapter();
  viaPopup.init('client-123');
  await viaPopup.signIn();
  const popupEntry = JSON.parse(localStorage.getItem(TOKEN_KEY));
  localStorage.clear();
  installGis();

  const viaRedirect = new GoogleDriveAdapter();
  const before = Date.now();
  const generation = viaRedirect.adoptToken('tok-redirect', 3599);
  assert.ok(viaRedirect.isConnected());
  assert.equal(localStorage.getItem(TOKEN_KEY), null, 'not stored before the account check');
  assert.equal(new GoogleDriveAdapter().isConnected(), false, 'a reload before the check finds no token');
  assert.equal(viaRedirect.keepToken(generation), true);
  const entry = JSON.parse(localStorage.getItem(TOKEN_KEY));
  assert.deepEqual(Object.keys(entry), Object.keys(popupEntry));
  assert.equal(entry.accessToken, 'tok-redirect');
  assert.ok(entry.expiresAt >= before + 3539 * 1000 && entry.expiresAt <= Date.now() + 3539 * 1000);
  assert.equal(gis.requests.length, 0, 'no requestAccessToken call');
  assert.equal(sessionStorage.getItem(TOKEN_KEY), null);
  assert.equal(new GoogleDriveAdapter().accessToken, 'tok-redirect', 'restored after a relaunch');
});

test('keepToken() and forgetToken() leave a newer token alone', async () => {
  const adapter = new GoogleDriveAdapter();
  adapter.init('client-123');
  const generation = adapter.adoptToken('tok-redirect', 3599);
  await adapter.signIn(); // a popup sign-in while the redirect token's check was pending
  assert.equal(adapter.keepToken(generation), false);
  assert.equal(adapter.forgetToken(generation), false);
  assert.equal(adapter.accessToken, 'tok-new');
  assert.equal(JSON.parse(localStorage.getItem(TOKEN_KEY)).accessToken, 'tok-new');
});

test('forgetToken() drops the token of its generation locally without revoking it', () => {
  seedToken(localStorage, { accessToken: 'tok-other-tab' });
  const adapter = new GoogleDriveAdapter();
  const generation = adapter.adoptToken('tok-other-account', 3599);
  assert.equal(adapter.forgetToken(generation), true);
  assert.equal(adapter.isConnected(), false);
  assert.equal(JSON.parse(localStorage.getItem(TOKEN_KEY)).accessToken, 'tok-other-tab', 'a stored token of another tab stays');
  assert.deepEqual(gis.revoked, []);
  assert.equal(adapter.forgetToken(generation), false, 'nothing left to drop');
});

test('hasRequestsInFlight() is true only while a Drive request runs', async () => {
  seedToken(localStorage);
  const adapter = new GoogleDriveAdapter();
  assert.equal(adapter.hasRequestsInFlight(), false);
  let answer;
  fetchImpl = () => new Promise((resolve) => { answer = resolve; });
  const running = adapter.getFileMetadata('file-1');
  await Promise.resolve();
  assert.equal(adapter.hasRequestsInFlight(), true);
  answer(new Response('{"id":"file-1"}', { status: 200 }));
  await running;
  assert.equal(adapter.hasRequestsInFlight(), false);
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

test('a 401 keeps a newer token that another tab stored meanwhile', async () => {
  seedToken(localStorage, { accessToken: 'tok-old' });
  const adapter = new GoogleDriveAdapter();
  seedToken(localStorage, { accessToken: 'tok-other-tab' });
  fetchImpl = async () => new Response('unauthorized', { status: 401 });

  await assert.rejects(() => adapter.getFileMetadata('file-1'), { message: 'AUTH_EXPIRED' });

  assert.equal(adapter.isConnected(), false);
  assert.equal(JSON.parse(localStorage.getItem(TOKEN_KEY)).accessToken, 'tok-other-tab');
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

// --- pushCatalog conflict check ---
const REMOTE_TIME = '2026-12-01T10:00:00.000Z';
const LINKED = { driveFileId: 'file-1', driveFolderId: 'folder-1', driveCoversFolderId: 'covers-1' };

function fakeDrive({ catalogFiles = [{ id: 'file-1', name: 'catalog.json', modifiedTime: REMOTE_TIME }], metadata = null } = {}) {
  return async (url, options = {}) => {
    const u = new URL(String(url));
    const json = (body) => new Response(JSON.stringify(body), { status: 200 });
    if (u.pathname.startsWith('/upload/')) {
      return json({ id: u.pathname.endsWith('/files') ? 'file-new' : 'file-1', modifiedTime: '2026-12-02T10:00:00.000Z' });
    }
    if (u.pathname === '/drive/v3/files' && (options.method || 'GET') === 'GET') return json({ files: catalogFiles });
    if (u.pathname === '/drive/v3/files/file-1' && u.searchParams.get('alt') === 'media') {
      return json({ schemaVersion: 2, updatedAt: REMOTE_TIME, items: [] });
    }
    if (u.pathname === '/drive/v3/files/file-1') {
      if (metadata) return metadata();
      return json({ id: 'file-1', name: 'catalog.json', modifiedTime: REMOTE_TIME, trashed: false });
    }
    return new Response('unexpected', { status: 404 });
  };
}

const uploads = () => fetchCalls.filter((c) => c.url.includes('/upload/'));
const trashedMeta = () => new Response(JSON.stringify({ id: 'file-1', modifiedTime: REMOTE_TIME, trashed: true }), { status: 200 });

test('pushCatalog() raises a conflict instead of overwriting an existing file without a baseline', async () => {
  seedToken(localStorage);
  const adapter = new GoogleDriveAdapter();
  fetchImpl = fakeDrive();

  await assert.rejects(
    () => adapter.pushCatalog({ items: [] }, { cached: { ...LINKED, lastRemoteModifiedTime: null } }),
    (err) => err instanceof SyncConflictError && err.fileId === 'file-1' && err.modifiedTime === REMOTE_TIME
  );
  assert.deepEqual(uploads(), []);
  // The caller decides again with a fresh sync: no catalog download for the error.
  assert.equal(fetchCalls.some((c) => c.url.includes('alt=media')), false);
});

test('pushCatalog() also checks a file found by name when no IDs are stored', async () => {
  seedToken(localStorage);
  const adapter = new GoogleDriveAdapter();
  fetchImpl = fakeDrive();

  await assert.rejects(
    () => adapter.pushCatalog({ items: [] }, { cached: { driveFolderId: 'folder-1', driveCoversFolderId: 'covers-1' } }),
    SyncConflictError
  );
  assert.deepEqual(uploads(), []);
});

test('pushCatalog() updates the file when the baseline matches the remote modifiedTime', async () => {
  seedToken(localStorage);
  const adapter = new GoogleDriveAdapter();
  fetchImpl = fakeDrive();

  const res = await adapter.pushCatalog({ items: [] }, { cached: { ...LINKED, lastRemoteModifiedTime: REMOTE_TIME } });
  assert.equal(res.fileId, 'file-1');
  assert.deepEqual(uploads().map((c) => c.options.method), ['PATCH']);
});

test('pushCatalog() creates the file when none exists yet, without a baseline', async () => {
  seedToken(localStorage);
  const adapter = new GoogleDriveAdapter();
  fetchImpl = fakeDrive({ catalogFiles: [] });

  const res = await adapter.pushCatalog({ items: [] }, { cached: { driveFolderId: 'folder-1', driveCoversFolderId: 'covers-1' } });
  assert.equal(res.fileId, 'file-new');
  assert.deepEqual(uploads().map((c) => c.options.method), ['POST']);
});

// Since issue #2, force skips only the modifiedTime comparison; the file is still resolved so a
// trashed catalog.json is never patched.
test('pushCatalog() with force overwrites without a conflict check', async () => {
  seedToken(localStorage);
  const adapter = new GoogleDriveAdapter();
  fetchImpl = fakeDrive();

  await adapter.pushCatalog({ items: [] }, { cached: { ...LINKED, lastRemoteModifiedTime: null }, force: true });
  assert.deepEqual(uploads().map((c) => c.options.method), ['PATCH']);
  assert.equal(fetchCalls.some((c) => c.url.includes('alt=media')), false);
});

test('pushCatalog() with force creates a new file instead of patching a trashed one', async () => {
  seedToken(localStorage);
  const adapter = new GoogleDriveAdapter();
  fetchImpl = fakeDrive({ catalogFiles: [], metadata: trashedMeta });

  const res = await adapter.pushCatalog({ items: [] }, { cached: { ...LINKED, lastRemoteModifiedTime: null }, force: true });
  assert.equal(res.fileId, 'file-new');
  assert.deepEqual(uploads().map((c) => c.options.method), ['POST']);
});

test('pushCatalog() aborts when the remote metadata cannot be read', async () => {
  seedToken(localStorage);
  const adapter = new GoogleDriveAdapter();
  const cached = { ...LINKED, lastRemoteModifiedTime: REMOTE_TIME };

  fetchImpl = fakeDrive({ metadata: () => new Response('backend error', { status: 500 }) });
  await assert.rejects(() => adapter.pushCatalog({ items: [] }, { cached }), (err) => err.status === 500);

  fetchImpl = fakeDrive({ metadata: () => { throw new TypeError('Failed to fetch'); } });
  await assert.rejects(() => adapter.pushCatalog({ items: [] }, { cached }), TypeError);

  assert.deepEqual(uploads(), []);
  assert.ok(adapter.isConnected());
});

// --- getRemoteState (issue #2) ---
const downloads = () => fetchCalls.filter((c) => c.url.includes('alt=media'));

test('getRemoteState() returns metadata only, without downloading the catalog', async () => {
  seedToken(localStorage);
  const adapter = new GoogleDriveAdapter();
  fetchImpl = fakeDrive();

  const state = await adapter.getRemoteState(LINKED);
  assert.deepEqual(state, {
    exists: true, fileId: 'file-1', modifiedTime: REMOTE_TIME, folderId: 'folder-1', coversFolderId: 'covers-1'
  });
  assert.deepEqual(downloads(), []);
  assert.deepEqual(fetchCalls.map((c) => new URL(c.url).pathname), ['/drive/v3/files/file-1']);
});

test('getRemoteState() treats a trashed or deleted cached file as missing and looks it up by name', async () => {
  seedToken(localStorage);
  const adapter = new GoogleDriveAdapter();

  fetchImpl = fakeDrive({ catalogFiles: [], metadata: trashedMeta });
  assert.equal((await adapter.getRemoteState(LINKED)).exists, false);

  fetchImpl = fakeDrive({ catalogFiles: [], metadata: () => new Response('gone', { status: 404 }) });
  const missing = await adapter.getRemoteState(LINKED);
  assert.equal(missing.exists, false);
  assert.equal(missing.fileId, null);

  fetchImpl = fakeDrive({
    catalogFiles: [{ id: 'file-2', name: 'catalog.json', modifiedTime: REMOTE_TIME }],
    metadata: trashedMeta
  });
  const found = await adapter.getRemoteState(LINKED);
  assert.equal(found.fileId, 'file-2');
  assert.deepEqual(downloads(), []);
});

test('getRemoteState() propagates other metadata errors', async () => {
  seedToken(localStorage);
  const adapter = new GoogleDriveAdapter();
  fetchImpl = fakeDrive({ metadata: () => new Response('backend error', { status: 500 }) });
  await assert.rejects(() => adapter.getRemoteState(LINKED), (err) => err.status === 500);
});

test('pushCatalog() creates a new file instead of patching a trashed one', async () => {
  seedToken(localStorage);
  const adapter = new GoogleDriveAdapter();
  fetchImpl = fakeDrive({ catalogFiles: [], metadata: trashedMeta });

  const res = await adapter.pushCatalog({ items: [] }, { cached: { ...LINKED, lastRemoteModifiedTime: REMOTE_TIME } });
  assert.equal(res.fileId, 'file-new');
  assert.deepEqual(uploads().map((c) => c.options.method), ['POST']);
});
