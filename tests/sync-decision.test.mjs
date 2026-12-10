// Unit tests for the three-way Drive sync decision in js/core/sync-decision.js (issue #2).
// Run from the repo root: node --test tests/*.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  decideSyncAction,
  needsRemoteCatalog,
  conflictReason,
  addPendingStamp,
  dropPendingStamp,
  isPendingStamp,
  isUnaccountedRemote,
  MAX_PENDING_PUSH_STAMPS
} from '../js/core/sync-decision.js';

// A linked device with a baseline, both catalogs non-empty and different updatedAt values.
const base = {
  hasBaseline: true,
  localDirty: false,
  remoteExists: true,
  remoteChanged: false,
  localHasItems: true,
  remoteHasItems: true,
  sameUpdatedAt: false,
  remoteIsOwnUpload: false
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
  const actions = new Set(['init-push', 'pull', 'push', 'conflict', 'noop', 'adopt-baseline', 'adopt-own-upload']);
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
  const contentActions = new Set(['pull', 'conflict', 'adopt-baseline', 'adopt-own-upload']);
  for (let mask = 0; mask < 1 << keys.length; mask++) {
    const input = Object.fromEntries(keys.map((k, i) => [k, Boolean(mask & (1 << i))]));
    // Where the catalog is downloaded, the table tests above pin the result down.
    if (!needsRemoteCatalog(input)) {
      const action = decideSyncAction({ ...input, remoteHasItems: null, sameUpdatedAt: null, remoteIsOwnUpload: null });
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

// --- issue #15: Drive holds one of this device's unconfirmed uploads ---
test('remote is an own unconfirmed upload not yet accounted for: adopt it, with or without a baseline, dirty or clean', () => {
  for (const hasBaseline of [true, false]) {
    for (const localDirty of [true, false]) {
      for (const remoteChanged of [true, false]) {
        // With a baseline, only a Drive version changed since it is new to this device.
        if (hasBaseline && !remoteChanged) continue;
        for (const localHasItems of [true, false]) {
          assert.equal(
            decide({ hasBaseline, localDirty, remoteChanged, localHasItems, remoteIsOwnUpload: true }),
            'adopt-own-upload',
            JSON.stringify({ hasBaseline, localDirty, remoteChanged, localHasItems })
          );
        }
      }
    }
  }
});

test('isUnaccountedRemote(): a Drive version counts unless it is the one recorded in the baseline', () => {
  assert.equal(isUnaccountedRemote({ hasBaseline: true, remoteChanged: true }), true);
  assert.equal(isUnaccountedRemote({ hasBaseline: true, remoteChanged: false }), false);
  // Without a baseline every observed version counts.
  assert.equal(isUnaccountedRemote({ hasBaseline: false, remoteChanged: true }), true);
  assert.equal(isUnaccountedRemote({ hasBaseline: false, remoteChanged: false }), true);
});

// The baseline already accounts for this Drive version (e.g. a confirmed retry of the stamp): it
// says nothing about an earlier attempt that may still land, so the ordinary table decides.
test('remote is an own stamp but Drive unchanged since the baseline: the ordinary table decides', () => {
  const own = { remoteChanged: false, remoteIsOwnUpload: true };
  assert.equal(decide({ ...own, localDirty: true, localHasItems: false }), 'conflict');
  assert.equal(conflictReason({ hasBaseline: true, localHasItems: false, remoteHasItems: true }), 'local-emptied');
  assert.equal(decide({ ...own, localDirty: true }), 'push');
  assert.equal(decide({ ...own, localDirty: false }), 'noop');
  assert.equal(decide({ ...own, localDirty: false, sameUpdatedAt: true }), 'noop');
  assert.equal(decide({ ...own, localDirty: true, localHasItems: false, remoteHasItems: false }), 'push');
});

// Review finding on PR #20: attempt A of T1 times out, retry B confirms T1 (baseline M_B/T1). The
// user empties the catalog; the download of B's unchanged T1 must not settle A's entry.
test('re-reading an already accounted Drive version does not settle a pending attempt', () => {
  let list = addPendingStamp([], 'T1'); // attempt A, timed out
  list = dropPendingStamp(addPendingStamp(list, 'T1'), 'T1'); // retry B confirmed
  assert.deepEqual(list, ['T1']);
  // Catalog emptied: Drive still holds B's T1 at the baseline's modifiedTime.
  const emptied = { localDirty: true, remoteChanged: false, localHasItems: false };
  assert.equal(isUnaccountedRemote({ hasBaseline: true, ...emptied }), false);
  assert.equal(decide({ ...emptied, remoteIsOwnUpload: isPendingStamp(list, 'T1') }), 'conflict');
  // Nothing dropped: "Drive-Version übernehmen" pulls T1, then T2 is pushed and confirmed.
  list = dropPendingStamp(addPendingStamp(list, 'T2'), 'T2');
  assert.deepEqual(list, ['T1']);
  // A lands late over T2: a new Drive version holding an own stamp, adopted and never pulled.
  assert.equal(decide({ localDirty: false, remoteChanged: true, remoteIsOwnUpload: isPendingStamp(list, 'T1') }), 'adopt-own-upload');
});

test('duplicate entries are not drained by repeated passes over the same Drive version', () => {
  let list = ['T1', 'T1'];
  // First pass: a new Drive version holding T1 is adopted, one entry goes, its modifiedTime
  // becomes the baseline.
  assert.equal(decide({ localDirty: true, remoteChanged: true, remoteIsOwnUpload: isPendingStamp(list, 'T1') }), 'adopt-own-upload');
  list = dropPendingStamp(list, 'T1');
  // The next pass reads the same version: no longer new, so no adopt and no drop.
  assert.equal(isUnaccountedRemote({ hasBaseline: true, remoteChanged: false }), false);
  assert.equal(decide({ localDirty: true, remoteChanged: false, remoteIsOwnUpload: isPendingStamp(list, 'T1') }), 'push');
  assert.deepEqual(list, ['T1']);
});

test('an own upload with equal updatedAt adopts the baseline in every case', () => {
  assert.equal(decide({ localDirty: true, remoteChanged: true, sameUpdatedAt: true, remoteIsOwnUpload: true }), 'adopt-baseline');
  assert.equal(decide({ hasBaseline: false, sameUpdatedAt: true, remoteIsOwnUpload: true }), 'adopt-baseline');
  // A late attempt of the snapshot this device still holds and already synced: adopt, not pull.
  assert.equal(decide({ localDirty: false, remoteChanged: true, sameUpdatedAt: true, remoteIsOwnUpload: true }), 'adopt-baseline');
  assert.equal(decide({ hasBaseline: false, localHasItems: false, remoteHasItems: false, sameUpdatedAt: true, remoteIsOwnUpload: true }), 'adopt-baseline');
  // Without an own upload these stay as before.
  assert.equal(decide({ localDirty: false, remoteChanged: true, sameUpdatedAt: true, remoteIsOwnUpload: false }), 'pull');
  assert.equal(decide({ hasBaseline: false, localHasItems: false, sameUpdatedAt: true, remoteIsOwnUpload: false }), 'pull');
});

test('remoteIsOwnUpload false or unknown leaves the table unchanged', () => {
  for (const remoteIsOwnUpload of [false, null, undefined]) {
    assert.equal(decide({ localDirty: true, remoteChanged: true, remoteIsOwnUpload }), 'conflict');
    assert.equal(decide({ localDirty: false, remoteChanged: true, remoteIsOwnUpload }), 'pull');
    assert.equal(decide({ localDirty: true, remoteChanged: false, remoteIsOwnUpload }), 'push');
    assert.equal(decide({ hasBaseline: false, remoteIsOwnUpload }), 'conflict');
  }
  // Without the remote catalog nothing is known about it.
  assert.equal(decide({ localDirty: true, remoteChanged: false, remoteHasItems: null, sameUpdatedAt: null, remoteIsOwnUpload: null }), 'push');
});

test('no remote file: init-push even when an own upload is pending', () => {
  assert.equal(decide({ remoteExists: false, remoteIsOwnUpload: true }), 'init-push');
});

test('after adopting the own upload, the re-decision pushes a newer local catalog, never an emptied one', () => {
  // The adopted baseline is the own upload's stamp; the newer local catalog is dirty, Drive unchanged.
  assert.equal(decide({ localDirty: true, remoteChanged: false, remoteIsOwnUpload: false }), 'push');
  assert.equal(decide({ localDirty: false, remoteChanged: false, remoteIsOwnUpload: false }), 'noop');
  // An emptied local catalog over a non-empty Drive still asks.
  assert.equal(decide({ localDirty: true, remoteChanged: false, localHasItems: false, remoteIsOwnUpload: false }), 'conflict');
});

test('addPendingStamp(): one entry per upload attempt, newest last, at most MAX_PENDING_PUSH_STAMPS', () => {
  assert.equal(MAX_PENDING_PUSH_STAMPS, 5);
  assert.deepEqual(addPendingStamp([], 'a'), ['a']);
  assert.deepEqual(addPendingStamp(['a', 'b'], 'c'), ['a', 'b', 'c']);
  // A retry of the same snapshot is another attempt: duplicates are kept.
  assert.deepEqual(addPendingStamp(['a', 'b'], 'a'), ['a', 'b', 'a']);
  assert.deepEqual(addPendingStamp(['a', 'a'], 'a'), ['a', 'a', 'a']);
  assert.deepEqual(addPendingStamp(['a', 'b', 'c', 'd', 'e'], 'f'), ['b', 'c', 'd', 'e', 'f']);
  assert.deepEqual(addPendingStamp(['a', 'a', 'a', 'a', 'a'], 'a'), ['a', 'a', 'a', 'a', 'a']);
  // Not an array (settings from older versions, damaged storage) counts as empty.
  assert.deepEqual(addPendingStamp(undefined, 'a'), ['a']);
  assert.deepEqual(addPendingStamp('x', 'a'), ['a']);
  // Never mutates its input.
  const list = ['a'];
  addPendingStamp(list, 'b');
  assert.deepEqual(list, ['a']);
});

test('dropPendingStamp(): a confirmed or observed upload removes only its own stamp', () => {
  // Older stamps stay: their uploads may still land on Drive later (a timed-out request).
  assert.deepEqual(dropPendingStamp(['a', 'b', 'c'], 'b'), ['a', 'c']);
  assert.deepEqual(dropPendingStamp(['a', 'b', 'c'], 'c'), ['a', 'b']);
  assert.deepEqual(dropPendingStamp(['a'], 'z'), ['a']);
  assert.deepEqual(dropPendingStamp(null, 'a'), []);
  // One entry per call: the newest occurrence goes, earlier attempts of the same snapshot stay.
  assert.deepEqual(dropPendingStamp(['a', 'b', 'a'], 'a'), ['a', 'b']);
  assert.deepEqual(dropPendingStamp(['a', 'a'], 'a'), ['a']);
  assert.deepEqual(dropPendingStamp(dropPendingStamp(['a', 'a'], 'a'), 'a'), []);
  const list = ['a', 'b'];
  dropPendingStamp(list, 'a');
  assert.deepEqual(list, ['a', 'b']);
});

test('isPendingStamp(): membership on the normalized list', () => {
  assert.equal(isPendingStamp(['a', 'b'], 'b'), true);
  assert.equal(isPendingStamp(['a', 'b'], 'z'), false);
  assert.equal(isPendingStamp(undefined, 'a'), false);
  assert.equal(isPendingStamp('abc', 'a'), false);
  assert.equal(isPendingStamp([1, null], null), false);
});

// T1 timed out, T2's answer was lost: the sync sees T2 on Drive. T1 must stay listed, so that a
// late T1 is still recognized as this device's own and never pulled over newer work (Q29).
test('a stamp seen on Drive leaves older pending stamps listed; a late older one is still own', () => {
  let list = addPendingStamp(addPendingStamp([], 'T1'), 'T2');
  assert.equal(isPendingStamp(list, 'T2'), true);
  // Seen on Drive while the local catalog is newer (T3): adopt.
  assert.equal(decide({ localDirty: true, remoteChanged: true, remoteIsOwnUpload: isPendingStamp(list, 'T2') }), 'adopt-own-upload');
  list = dropPendingStamp(list, 'T2');
  assert.deepEqual(list, ['T1']);
  // The re-decision pushes T3, whose upload is confirmed.
  assert.equal(decide({ localDirty: true, remoteChanged: false, remoteIsOwnUpload: false }), 'push');
  list = dropPendingStamp(addPendingStamp(list, 'T3'), 'T3');
  assert.deepEqual(list, ['T1']);
  // T1 lands late: local clean, Drive changed. Without the stamp this would be a silent pull.
  assert.equal(decide({ localDirty: false, remoteChanged: true, remoteIsOwnUpload: isPendingStamp(list, 'T1') }), 'adopt-own-upload');
  assert.equal(decide({ localDirty: false, remoteChanged: true, remoteIsOwnUpload: false }), 'pull');
});

// Attempt 1 of T1 times out before it commits; a retry of the unchanged T1 is confirmed. Attempt 1
// may still land after a newer T2, so one T1 entry must stay listed.
test('a confirmed retry of the same snapshot keeps the entry of the earlier attempt', () => {
  let list = addPendingStamp([], 'T1'); // attempt 1, timed out
  list = addPendingStamp(list, 'T1'); // retry
  list = dropPendingStamp(list, 'T1'); // retry confirmed
  assert.deepEqual(list, ['T1']);
  list = dropPendingStamp(addPendingStamp(list, 'T2'), 'T2'); // T2 pushed and confirmed
  assert.deepEqual(list, ['T1']);
  // Attempt 1 lands late over T2: adopted as an own upload, never pulled.
  assert.equal(decide({ localDirty: false, remoteChanged: true, remoteIsOwnUpload: isPendingStamp(list, 'T1') }), 'adopt-own-upload');
  // Each adopt removes one entry, so repeated adopts end.
  assert.deepEqual(dropPendingStamp(list, 'T1'), []);
});
