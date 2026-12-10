// Unit tests for the own-photo cache helpers in js/storage/storage-interface.js (issue #9):
// version header, guards and listCoverIds(). The Cache API is a small in-memory stub.
// Run from the repo root: node --test tests/*.test.mjs
import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';

const BASE = 'https://app.example/plattenregal/';
const entries = new Map(); // url → { body: ArrayBuffer, headers: [[name, value]] }
const calls = []; // 'open' | 'put <url>' | 'delete <url>' | 'guard'

const putDelays = []; // ms per coming put() before it commits: lets puts finish out of order
const coverCache = {
  async put(url, resp) {
    calls.push(`put ${url}`);
    const body = await resp.arrayBuffer();
    const delay = putDelays.shift() || 0;
    if (delay) await new Promise((r) => setTimeout(r, delay));
    entries.set(url, { body, headers: [...resp.headers] });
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

test('writes for one item run one after another: a slow older put cannot land after a newer one', async () => {
  putDelays.push(40, 0); // without ordering, the first put would commit last
  const order = [];
  const older = store.saveCoverBlob('l0', jpeg('old'), 'v1', { guard: () => { order.push('guard old'); return true; } });
  const newer = store.saveCoverBlob('l0', jpeg('new'), 'v2', { guard: () => { order.push('guard new'); return true; } });
  assert.deepEqual(await Promise.all([older, newer]), ['saved', 'saved']);
  const read = await store.getCoverBlob('l0');
  assert.equal(read.version, 'v2');
  assert.equal(await read.blob.text(), 'new');
  assert.deepEqual(order, ['guard old', 'guard new']);
  const putsAndGuards = calls.filter((c) => c.startsWith('put'));
  assert.equal(putsAndGuards.length, 2);
});

test('the guard of a queued write runs when the write starts, after the earlier one finished', async () => {
  putDelays.push(30);
  let allowed = true;
  const first = store.saveCoverBlob('l0', jpeg('editor'), 'v2');
  const stale = store.saveCoverBlob('l0', jpeg('download'), 'v1', { guard: () => allowed });
  allowed = false; // decided after both calls, before the queued write starts
  assert.deepEqual(await Promise.all([first, stale]), ['saved', 'refused']);
  assert.equal((await store.getCoverBlob('l0')).version, 'v2');
});

test('a delete waits for a running write of the same item; other items are not held up', async () => {
  putDelays.push(40);
  const slow = store.saveCoverBlob('l0', jpeg('p'), 'v1');
  const del = store.deleteCoverBlob('l0');
  const other = store.saveCoverBlob('l1', jpeg('q'), 'v1');
  assert.equal(await other, 'saved');
  assert.ok(entries.has(url('l1')), 'l1 written while l0 still waits');
  assert.equal(entries.has(url('l0')), false, 'l0 not committed yet');
  assert.deepEqual(await Promise.all([slow, del]), ['saved', true]);
  assert.equal(entries.has(url('l0')), false, 'the delete ran after the write');
});

test('a queued write runs even when the one before it failed', async () => {
  const realPut = coverCache.put;
  let fail = true;
  coverCache.put = async (...args) => {
    if (fail) { fail = false; throw new Error('QuotaExceededError'); }
    return realPut.apply(coverCache, args);
  };
  try {
    const results = await Promise.all([store.saveCoverBlob('l0', jpeg('a'), 'v1'), store.saveCoverBlob('l0', jpeg('b'), 'v2')]);
    assert.deepEqual(results, ['unavailable', 'saved']);
    assert.equal((await store.getCoverBlob('l0')).version, 'v2');
  } finally {
    coverCache.put = realPut;
  }
});

test('a version that cannot be encoded: the guard runs first, then "unavailable" instead of a rejection', async () => {
  let guarded = false;
  const result = await store.saveCoverBlob('l0', jpeg('p'), '\ud800', { guard: () => { guarded = true; return true; } });
  assert.equal(result, 'unavailable');
  assert.equal(guarded, true);
  assert.equal(entries.size, 0);
  assert.equal(await store.saveCoverBlob('l0', jpeg('p'), '\ud800', { guard: () => false }), 'refused');
});
