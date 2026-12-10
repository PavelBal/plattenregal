// Unit tests for the own-photo cache helpers in js/storage/storage-interface.js (issue #9):
// version header, guards and listCoverIds(). The Cache API is a small in-memory stub.
// Run from the repo root: node --test tests/*.test.mjs
import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';

const BASE = 'https://app.example/plattenregal/';
const entries = new Map(); // url → { body: ArrayBuffer, headers: [[name, value]] }
const calls = []; // 'open' | 'put <url>' | 'delete <url>' | 'guard'

const coverCache = {
  async put(url, resp) {
    calls.push(`put ${url}`);
    entries.set(url, { body: await resp.arrayBuffer(), headers: [...resp.headers] });
  },
  async match(url) {
    const e = entries.get(url);
    return e ? new Response(e.body, { headers: e.headers }) : undefined;
  },
  async delete(url) {
    calls.push(`delete ${url}`);
    return entries.delete(url);
  },
  async keys() {
    return [...entries.keys()].map((url) => ({ url }));
  }
};

const cachesStub = {
  async open(name) {
    calls.push('open');
    assert.equal(name, 'plattenregal-covers-v1');
    return coverCache;
  }
};

globalThis.window = { location: { href: `${BASE}index.html?x=1#top` }, caches: cachesStub };
globalThis.caches = cachesStub;

const { LocalStorageAdapter } = await import('../js/storage/storage-interface.js');
const store = new LocalStorageAdapter();

beforeEach(() => {
  entries.clear();
  calls.length = 0;
});

const url = (id) => `${BASE}_local_covers/${encodeURIComponent(id)}.jpg`;
const jpeg = (text) => new Blob([text], { type: 'image/jpeg' });

test('the version round-trips URI-encoded in X-Cover-Version, keyed relative to the app', async () => {
  const V = '2026-12-03T10:00:00.000Z';
  assert.equal(await store.saveCoverBlob('l0', jpeg('photo'), V), 'saved');
  const stored = entries.get(url('l0'));
  assert.ok(stored, 'stored under ./_local_covers/<id>.jpg');
  const header = new Headers(stored.headers).get('X-Cover-Version');
  assert.equal(header, encodeURIComponent(V));
  const read = await store.getCoverBlob('l0');
  assert.equal(read.version, V);
  assert.equal(await read.blob.text(), 'photo');
});

test('unusual versions and item IDs survive the encoding', async () => {
  const V = 'ä ö\r\nx%2F';
  await store.saveCoverBlob('a b/ü', jpeg('p'), V);
  assert.ok(entries.has(url('a b/ü')));
  assert.equal((await store.getCoverBlob('a b/ü')).version, V);
});

test('no version: no header, read back as null', async () => {
  await store.saveCoverBlob('l0', jpeg('p'));
  assert.equal(new Headers(entries.get(url('l0')).headers).has('X-Cover-Version'), false);
  assert.equal((await store.getCoverBlob('l0')).version, null);
  await store.saveCoverBlob('l1', jpeg('p'), null);
  assert.equal((await store.getCoverBlob('l1')).version, null);
});

test('a legacy entry or a malformed header reads as version null', async () => {
  entries.set(url('legacy'), { body: await jpeg('old').arrayBuffer(), headers: [['content-type', 'image/jpeg']] });
  entries.set(url('bad'), { body: await jpeg('x').arrayBuffer(), headers: [['x-cover-version', '%E0%A4%A']] });
  const legacy = await store.getCoverBlob('legacy');
  assert.equal(legacy.version, null);
  assert.equal(await legacy.blob.text(), 'old');
  assert.equal((await store.getCoverBlob('bad')).version, null);
  assert.equal(await store.getCoverBlob('missing'), null);
});

test('saveCoverBlob: the guard runs after the cache is open, right before the put; false writes nothing ("refused")', async () => {
  const refused = await store.saveCoverBlob('l0', jpeg('p'), 'v', {
    guard: () => { calls.push('guard'); return false; }
  });
  assert.equal(refused, 'refused');
  assert.equal(entries.size, 0);
  assert.deepEqual(calls, ['open', 'guard']);
  calls.length = 0;
  assert.equal(await store.saveCoverBlob('l0', jpeg('p'), 'v', { guard: () => { calls.push('guard'); return true; } }), 'saved');
  assert.deepEqual(calls, ['open', 'guard', `put ${url('l0')}`]);
});

test('deleteCoverBlob: a guard returning false deletes nothing; true or no guard deletes', async () => {
  await store.saveCoverBlob('l0', jpeg('p'), 'v');
  calls.length = 0;
  assert.equal(await store.deleteCoverBlob('l0', { guard: () => { calls.push('guard'); return false; } }), false);
  assert.ok(entries.has(url('l0')));
  assert.deepEqual(calls, ['open', 'guard']);
  assert.equal(await store.deleteCoverBlob('l0', { guard: () => true }), true);
  assert.equal(entries.has(url('l0')), false);
  await store.saveCoverBlob('l1', jpeg('p'));
  assert.equal(await store.deleteCoverBlob('l1'), true);
  assert.equal(entries.size, 0);
});

test('listCoverIds: only this app\'s cover entries, decoded; others and undecodable ones skipped', async () => {
  await store.saveCoverBlob('l0', jpeg('p'));
  await store.saveCoverBlob('a b/ü', jpeg('p'));
  const body = await jpeg('x').arrayBuffer();
  for (const other of [
    `${BASE}_local_covers/bad%E0.jpg`,          // undecodable
    `${BASE}_local_covers/l9.png`,              // not .jpg
    `${BASE}other/_local_covers/l8.jpg`,        // another path
    'https://app.example/_local_covers/l7.jpg', // another app base
    `${BASE}index.html`
  ]) {
    entries.set(other, { body, headers: [] });
  }
  assert.deepEqual((await store.listCoverIds()).sort(), ['a b/ü', 'l0']);
});

test('without the Cache API every helper is a safe no-op', async () => {
  const saved = window.caches;
  delete window.caches;
  try {
    assert.equal(await store.saveCoverBlob('l0', jpeg('p'), 'v'), 'unavailable');
    assert.equal(await store.getCoverBlob('l0'), null);
    assert.equal(await store.deleteCoverBlob('l0'), false);
    assert.deepEqual(await store.listCoverIds(), []);
    assert.equal(calls.length, 0);
  } finally {
    window.caches = saved;
  }
});

test('a Cache API that throws or rejects: save is "unavailable", reads and deletes fail softly', async () => {
  const realOpen = cachesStub.open;
  const realPut = coverCache.put;
  try {
    cachesStub.open = () => Promise.reject(new Error('SecurityError: private mode'));
    let guarded = false;
    assert.equal(await store.saveCoverBlob('l0', jpeg('p'), 'v', { guard: () => { guarded = true; return true; } }), 'unavailable');
    assert.equal(guarded, false, 'the guard does not run without a cache');
    assert.equal(await store.getCoverBlob('l0'), null);
    assert.equal(await store.deleteCoverBlob('l0'), false);
    assert.deepEqual(await store.listCoverIds(), []);
    cachesStub.open = () => { throw new Error('sync throw'); };
    assert.equal(await store.saveCoverBlob('l0', jpeg('p'), 'v'), 'unavailable');
    assert.equal(await store.getCoverBlob('l0'), null);
    cachesStub.open = realOpen;
    coverCache.put = async () => { throw new Error('QuotaExceededError'); };
    assert.equal(await store.saveCoverBlob('l0', jpeg('p'), 'v', { guard: () => true }), 'unavailable');
    assert.equal(entries.size, 0);
  } finally {
    cachesStub.open = realOpen;
    coverCache.put = realPut;
  }
});

test('a refused guard wins over an available cache: "refused", not "unavailable"', async () => {
  assert.equal(await store.saveCoverBlob('l0', jpeg('p'), 'v', { guard: () => false }), 'refused');
});
