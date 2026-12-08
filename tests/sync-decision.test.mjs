// Unit tests for the three-way Drive sync decision in js/core/sync-decision.js (issue #2).
// Run from the repo root: node --test tests/*.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { decideSyncAction, needsRemoteCatalog, conflictReason } from '../js/core/sync-decision.js';

// A linked device with a baseline, both catalogs non-empty and different updatedAt values.
const base = {
  hasBaseline: true,
  localDirty: false,
  remoteExists: true,
  remoteChanged: false,
  localHasItems: true,
  remoteHasItems: true,
  sameUpdatedAt: false
};
const decide = (patch) => decideSyncAction({ ...base, ...patch });

test('with a baseline: the four-cell table', () => {
  assert.equal(decide({ localDirty: false, remoteChanged: false }), 'noop');
  assert.equal(decide({ localDirty: false, remoteChanged: true }), 'pull');
  assert.equal(decide({ localDirty: true, remoteChanged: false }), 'push');
  assert.equal(decide({ localDirty: true, remoteChanged: true }), 'conflict');
});

test('no remote file: create it from local, with or without a baseline', () => {
  for (const hasBaseline of [true, false]) {
    for (const localDirty of [true, false]) {
      for (const localHasItems of [true, false]) {
        assert.equal(decide({ remoteExists: false, hasBaseline, localDirty, localHasItems, remoteHasItems: false }), 'init-push');
      }
    }
  }
});

test('no baseline: empty local pulls, even when the remote is empty too', () => {
  assert.equal(decide({ hasBaseline: false, localHasItems: false, remoteHasItems: true }), 'pull');
  assert.equal(decide({ hasBaseline: false, localHasItems: false, remoteHasItems: false }), 'pull');
  assert.equal(decide({ hasBaseline: false, localHasItems: false, remoteHasItems: true, sameUpdatedAt: true }), 'pull');
});

test('no baseline: empty remote pushes a non-empty local catalog', () => {
  assert.equal(decide({ hasBaseline: false, localHasItems: true, remoteHasItems: false }), 'push');
});

test('no baseline: equal updatedAt adopts the baseline, otherwise conflict', () => {
  assert.equal(decide({ hasBaseline: false, sameUpdatedAt: true }), 'adopt-baseline');
  assert.equal(decide({ hasBaseline: false, sameUpdatedAt: false }), 'conflict');
});

test('no baseline: localDirty and remoteChanged do not matter', () => {
  for (const localDirty of [true, false]) {
    for (const remoteChanged of [true, false]) {
      assert.equal(decide({ hasBaseline: false, localDirty, remoteChanged, sameUpdatedAt: false }), 'conflict');
      assert.equal(decide({ hasBaseline: false, localDirty, remoteChanged, sameUpdatedAt: true }), 'adopt-baseline');
    }
  }
});

test('empty local catalog never auto-pushes over a non-empty remote one', () => {
  // local cleared (changed) and remote unchanged: conflict, not push
  assert.equal(decide({ localDirty: true, remoteChanged: false, localHasItems: false, remoteHasItems: true }), 'conflict');
  // local cleared and remote changed: conflict
  assert.equal(decide({ localDirty: true, remoteChanged: true, localHasItems: false, remoteHasItems: true }), 'conflict');
  // local empty but unchanged since the last sync, remote changed: pull
  assert.equal(decide({ localDirty: false, remoteChanged: true, localHasItems: false, remoteHasItems: true }), 'pull');
});

test('an empty local catalog may replace an empty remote one', () => {
  assert.equal(decide({ localDirty: true, remoteChanged: false, localHasItems: false, remoteHasItems: false }), 'push');
});

test('a remote emptied on another device is pulled when local is unchanged', () => {
  assert.equal(decide({ localDirty: false, remoteChanged: true, localHasItems: true, remoteHasItems: false }), 'pull');
});

test('every input combination yields one of the known actions', () => {
  const actions = new Set(['init-push', 'pull', 'push', 'conflict', 'noop', 'adopt-baseline']);
  const keys = Object.keys(base);
  for (let mask = 0; mask < 1 << keys.length; mask++) {
    const input = Object.fromEntries(keys.map((k, i) => [k, Boolean(mask & (1 << i))]));
    const action = decideSyncAction(input);
    assert.ok(actions.has(action), `${JSON.stringify(input)} -> ${action}`);
    // Never an automatic push of an empty local catalog over a non-empty remote one.
    if (input.remoteExists && !input.localHasItems && input.remoteHasItems) {
      assert.notEqual(action, 'push', JSON.stringify(input));
    }
  }
});

test('every decision that reads remote content gets it (needsRemoteCatalog ties to decideSyncAction)', () => {
  const keys = ['hasBaseline', 'localDirty', 'remoteExists', 'remoteChanged', 'localHasItems'];
  const contentActions = new Set(['pull', 'conflict', 'adopt-baseline']);
  for (let mask = 0; mask < 1 << keys.length; mask++) {
    const input = Object.fromEntries(keys.map((k, i) => [k, Boolean(mask & (1 << i))]));
    // Where the catalog is downloaded, the table tests above pin the result down.
    if (!needsRemoteCatalog(input)) {
      const action = decideSyncAction({ ...input, remoteHasItems: null, sameUpdatedAt: null });
      assert.ok(!contentActions.has(action), `${JSON.stringify(input)} -> ${action} without the remote catalog`);
    }
  }
});

test('a branch that needs unknown remote content answers conflict, never push or pull', () => {
  assert.equal(decide({ hasBaseline: false, remoteHasItems: null, sameUpdatedAt: null }), 'conflict');
  assert.equal(decide({ hasBaseline: false, localHasItems: false, remoteHasItems: null, sameUpdatedAt: null }), 'conflict');
  assert.equal(decide({ localDirty: false, remoteChanged: true, remoteHasItems: null }), 'conflict');
  assert.equal(decide({ localDirty: true, localHasItems: false, remoteHasItems: null }), 'conflict');
  // Branches that do not read the content are unaffected.
  assert.equal(decide({ localDirty: false, remoteChanged: false, remoteHasItems: null, sameUpdatedAt: null }), 'noop');
  assert.equal(decide({ localDirty: true, remoteChanged: false, remoteHasItems: null, sameUpdatedAt: null }), 'push');
});

test('needsRemoteCatalog(): metadata only for no-op and a plain push', () => {
  const n = (patch) => needsRemoteCatalog({ ...base, ...patch });
  assert.equal(n({ localDirty: false, remoteChanged: false }), false);
  assert.equal(n({ localDirty: true, remoteChanged: false }), false);
  assert.equal(n({ localDirty: true, remoteChanged: false, localHasItems: false }), true);
  assert.equal(n({ remoteChanged: true }), true);
  assert.equal(n({ hasBaseline: false }), true);
  assert.equal(n({ remoteExists: false, hasBaseline: false }), false);
});

test('conflictReason() selects the dialog text', () => {
  assert.equal(conflictReason({ hasBaseline: false, localHasItems: true, remoteHasItems: true }), 'no-baseline');
  assert.equal(conflictReason({ hasBaseline: true, localHasItems: false, remoteHasItems: true }), 'local-emptied');
  assert.equal(conflictReason({ hasBaseline: true, localHasItems: true, remoteHasItems: true }), 'remote-changed');
  assert.equal(conflictReason({ hasBaseline: true, localHasItems: false, remoteHasItems: false }), 'remote-changed');
});

// --- issue #7: an upload that reached Drive while its response was lost ---
test('with a baseline, both changed and equal updatedAt: adopt the baseline instead of a conflict', () => {
  assert.equal(decide({ localDirty: true, remoteChanged: true, sameUpdatedAt: true }), 'adopt-baseline');
  assert.equal(decide({ localDirty: true, remoteChanged: true, sameUpdatedAt: false }), 'conflict');
  // Unknown content stays a conflict; the content is always downloaded for this case.
  assert.equal(decide({ localDirty: true, remoteChanged: true, sameUpdatedAt: null }), 'conflict');
  assert.equal(needsRemoteCatalog({ ...base, localDirty: true, remoteChanged: true }), true);
});
