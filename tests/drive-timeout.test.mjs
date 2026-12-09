// Unit tests for Drive request deadlines and aborts in js/storage/google-drive-adapter.js (issue #7).
// Run from the repo root: node --test tests/*.test.mjs
// fetch is stubbed per test and honors the AbortSignal like a browser; setTimeout is mocked so the
// deadlines (20 s metadata, 30 s catalog, 60 s covers) can be advanced without waiting.
import { test, beforeEach, afterEach, mock } from 'node:test';
import assert from 'node:assert/strict';
import { GoogleDriveAdapter } from '../js/storage/google-drive-adapter.js';

const TOKEN_KEY = 'plattenregal_gdrive_token';

class MemoryStorage {
  constructor() { this.map = new Map(); }
  getItem(k) { return this.map.has(k) ? this.map.get(k) : null; }
  setItem(k, v) { this.map.set(k, String(v)); }
  removeItem(k) { this.map.delete(k); }
}

const abortError = () => Object.assign(new Error('The operation was aborted.'), { name: 'AbortError' });

// A promise that never settles on its own but rejects like fetch() when the signal aborts.
function hangUntilAborted(signal) {
  return new Promise((_, reject) => {
    if (signal.aborted) reject(abortError());
    signal.addEventListener('abort', () => reject(abortError()), { once: true });
  });
}

let calls;
let respond; // (url, options) => Promise<Response-like>

beforeEach(() => {
  globalThis.localStorage = new MemoryStorage();
  globalThis.sessionStorage = new MemoryStorage();
  globalThis.localStorage.setItem(TOKEN_KEY, JSON.stringify({ accessToken: 'tok', expiresAt: Date.now() + 3600 * 1000 }));
  calls = [];
  respond = (url, options) => hangUntilAborted(options.signal);
  globalThis.fetch = (url, options = {}) => {
    calls.push({ url: String(url), options });
    return respond(String(url), options);
  };
  mock.timers.enable({ apis: ['setTimeout'] });
});

afterEach(() => {
  mock.timers.reset();
});

// Settles a promise state probe after pending microtasks.
async function settled(promise) {
  let state = 'pending';
  promise.then(() => { state = 'resolved'; }, () => { state = 'rejected'; });
  for (let i = 0; i < 20; i++) await Promise.resolve();
  return state;
}

test('a metadata request that never answers rejects with code TIMEOUT after 20 s', async () => {
  const adapter = new GoogleDriveAdapter();
  const pending = adapter.getFileMetadata('file-1');
  mock.timers.tick(19999);
  assert.equal(await settled(pending), 'pending');
  mock.timers.tick(1);
  await assert.rejects(pending, (err) => err.code === 'TIMEOUT');
  assert.equal(calls[0].options.signal.aborted, true);
});

test('a catalog download waits 30 s, a cover upload 60 s', async () => {
  const adapter = new GoogleDriveAdapter();
  const download = adapter.downloadCatalog('file-1');
  mock.timers.tick(20000);
  assert.equal(await settled(download), 'pending');
  mock.timers.tick(10000);
  await assert.rejects(download, (err) => err.code === 'TIMEOUT');

  // uploadCover: the lookup by name answers at once, the upload hangs.
  respond = (url, options) => (url.includes('/upload/')
    ? hangUntilAborted(options.signal)
    : Promise.resolve(new Response(JSON.stringify({ files: [] }), { status: 200 })));
  const upload = adapter.uploadCover('i1', new Blob(['x'], { type: 'image/jpeg' }),
    { cached: { driveFolderId: 'folder-1', driveCoversFolderId: 'covers-1' } });
  for (let i = 0; i < 20; i++) await Promise.resolve();
  mock.timers.tick(59999);
  assert.equal(await settled(upload), 'pending');
  mock.timers.tick(1);
  await assert.rejects(upload, (err) => err.code === 'TIMEOUT');
});

test('a body that stalls after the headers times out too', async () => {
  const adapter = new GoogleDriveAdapter();
  respond = (url, options) => Promise.resolve({
    ok: true,
    status: 200,
    json: () => hangUntilAborted(options.signal),
    text: () => hangUntilAborted(options.signal),
    blob: () => hangUntilAborted(options.signal)
  });
  const pending = adapter.downloadCatalog('file-1');
  for (let i = 0; i < 20; i++) await Promise.resolve();
  mock.timers.tick(30000);
  await assert.rejects(pending, (err) => err.code === 'TIMEOUT');
});

test('the deadline is cleared once the body is read', async () => {
  const adapter = new GoogleDriveAdapter();
  respond = () => Promise.resolve(new Response(JSON.stringify({ id: 'file-1', modifiedTime: 't' }), { status: 200 }));
  const meta = await adapter.getFileMetadata('file-1');
  assert.equal(meta.id, 'file-1');
  mock.timers.tick(120000);
  assert.equal(calls[0].options.signal.aborted, false);
});

test('abortInFlight() rejects running requests with code ABORTED', async () => {
  const adapter = new GoogleDriveAdapter();
  const pending = adapter.getFileMetadata('file-1');
  for (let i = 0; i < 5; i++) await Promise.resolve();
  adapter.abortInFlight({ includeWrites: true });
  await assert.rejects(pending, (err) => err.code === 'ABORTED');
  // An aborted request is not also reported as a timeout later.
  mock.timers.tick(60000);
});

test('abortInFlight({ includeWrites: false }) aborts reads but leaves an upload running', async () => {
  const adapter = new GoogleDriveAdapter();
  let finishUpload;
  respond = (url, options) => {
    if (options.method === 'PATCH') {
      return new Promise((resolve, reject) => {
        finishUpload = () => resolve(new Response(JSON.stringify({ id: 'file-1', modifiedTime: 'm2' }), { status: 200 }));
        options.signal.addEventListener('abort', () => reject(abortError()), { once: true });
      });
    }
    if (url.includes('fields=id,name,modifiedTime,trashed')) {
      return Promise.resolve(new Response(JSON.stringify({ id: 'file-1', modifiedTime: 'm1', trashed: false }), { status: 200 }));
    }
    return hangUntilAborted(options.signal);
  };
  const cached = { driveFileId: 'file-1', driveFolderId: 'folder-1', driveCoversFolderId: 'covers-1', lastRemoteModifiedTime: 'm1' };
  const push = adapter.pushCatalog({ items: [] }, { cached });
  const read = adapter.downloadCatalog('file-1');
  for (let i = 0; i < 20; i++) await Promise.resolve();
  assert.equal(typeof finishUpload, 'function', 'upload in flight');

  adapter.abortInFlight({ includeWrites: false });
  await assert.rejects(read, (err) => err.code === 'ABORTED');
  const patch = calls.find((c) => c.options.method === 'PATCH');
  assert.equal(patch.options.signal.aborted, false);
  finishUpload();
  const res = await push;
  assert.equal(res.modifiedTime, 'm2');
});

test('abortInFlight({ includeWrites: true }) also aborts an upload', async () => {
  const adapter = new GoogleDriveAdapter();
  respond = (url, options) => (options.method === 'PATCH'
    ? hangUntilAborted(options.signal)
    : Promise.resolve(new Response(JSON.stringify({ id: 'file-1', modifiedTime: 'm1', trashed: false }), { status: 200 })));
  const cached = { driveFileId: 'file-1', driveFolderId: 'folder-1', driveCoversFolderId: 'covers-1', lastRemoteModifiedTime: 'm1' };
  const push = adapter.pushCatalog({ items: [] }, { cached });
  for (let i = 0; i < 20; i++) await Promise.resolve();
  adapter.abortInFlight({ includeWrites: true });
  await assert.rejects(push, (err) => err.code === 'ABORTED');
});

test('a body that finishes only after the deadline fired still rejects with TIMEOUT', async () => {
  const adapter = new GoogleDriveAdapter();
  // The body ignores the abort and resolves 5 s after the 20 s deadline.
  respond = () => Promise.resolve({
    ok: true,
    status: 200,
    json: () => new Promise((resolve) => setTimeout(() => resolve({ id: 'late' }), 25000))
  });
  const pending = adapter.getFileMetadata('file-1');
  for (let i = 0; i < 20; i++) await Promise.resolve();
  mock.timers.tick(20000);
  mock.timers.tick(5000);
  await assert.rejects(pending, (err) => err.code === 'TIMEOUT');
});
