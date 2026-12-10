// Three-way Drive sync decision (pure, no I/O).
//
// The baseline is the state of the last successful sync: the Drive modifiedTime of catalog.json
// and the local catalog.updatedAt. localDirty / remoteChanged compare against it.

// Whether the decision needs the downloaded remote catalog. Without it, pass remoteHasItems,
// sameUpdatedAt and remoteIsOwnUpload as null to decideSyncAction().
export function needsRemoteCatalog({ hasBaseline, localDirty, remoteExists, remoteChanged, localHasItems }) {
  return Boolean(remoteExists && (!hasBaseline || remoteChanged || (localDirty && !localHasItems)));
}

// Returns 'init-push' | 'pull' | 'push' | 'conflict' | 'noop' | 'adopt-baseline' |
// 'adopt-own-upload'.
// remoteHasItems / sameUpdatedAt are null when the remote catalog was not downloaded; a branch
// that needs one of them and gets null answers 'conflict' (never an unchecked push or pull).
// remoteIsOwnUpload: the remote catalog's updatedAt is one of this device's pending upload stamps
// (an upload whose answer never arrived). It counts only for a Drive version this device has not
// accounted for yet (isUnaccountedRemote()): the version recorded in the baseline says nothing
// about another attempt still on its way, so then the ordinary table decides. A counted own
// upload means Drive holds this device's own snapshot. With equal updatedAt (sameUpdatedAt) that
// is the local catalog itself and the answer is 'adopt-baseline', never a pull. Otherwise
// 'adopt-own-upload' records it as the baseline and the caller decides again, which pushes newer
// local work instead of asking or pulling the older snapshot over it.
// null (not downloaded) or false only skips these adopts; it never leads to a conflict by itself.
export function decideSyncAction({
  hasBaseline,
  localDirty,
  remoteExists,
  remoteChanged,
  localHasItems,
  remoteHasItems = null,
  sameUpdatedAt = null,
  remoteIsOwnUpload = null
}) {
  const unknown = (v) => v === null || v === undefined;
  if (!remoteExists) return 'init-push';
  // Drive holds a snapshot this device sent, in a version not yet accounted for. With equal
  // updatedAt it is the local catalog itself (a late attempt of an upload that was retried and
  // confirmed): adopt it, never pull it.
  if (remoteIsOwnUpload === true && isUnaccountedRemote({ hasBaseline, remoteChanged })) {
    return sameUpdatedAt === true ? 'adopt-baseline' : 'adopt-own-upload';
  }

  if (!hasBaseline) {
    // First connect, upgrade, or after "Trennen"/account switch: compare the catalogs themselves.
    if (unknown(remoteHasItems) || unknown(sameUpdatedAt)) return 'conflict';
    if (!localHasItems) return 'pull';
    if (!remoteHasItems) return 'push';
    if (sameUpdatedAt) return 'adopt-baseline';
    return 'conflict';
  }

  if (!localDirty) {
    if (!remoteChanged) return 'noop';
    return unknown(remoteHasItems) ? 'conflict' : 'pull';
  }
  // Both changed. Equal updatedAt means Drive holds this device's catalog: an upload that reached
  // Drive while its response was lost (a timeout). Adopt instead of asking.
  if (remoteChanged) return sameUpdatedAt === true ? 'adopt-baseline' : 'conflict';
  // An emptied local catalog never replaces a non-empty Drive catalog without asking.
  if (!localHasItems) {
    if (unknown(remoteHasItems) || remoteHasItems) return 'conflict';
  }
  return 'push';
}

// Whether the Drive version is one this device has not accounted for yet: any version without a
// baseline, otherwise one whose modifiedTime differs from the baseline's. Only such a version may
// settle a pending upload stamp; re-reading the baseline's version (for example a confirmed retry
// of the same snapshot) says nothing about an earlier attempt that may still land.
export function isUnaccountedRemote({ hasBaseline, remoteChanged }) {
  return !hasBaseline || Boolean(remoteChanged);
}

// Why a 'conflict' was decided; selects the text of the conflict dialog.
// 'no-baseline' | 'local-emptied' | 'remote-changed'
export function conflictReason({ hasBaseline, localHasItems, remoteHasItems }) {
  if (!hasBaseline) return 'no-baseline';
  if (!localHasItems && remoteHasItems) return 'local-emptied';
  return 'remote-changed';
}

// Pending upload stamps: one entry per upload attempt whose answer has not arrived, holding the
// snapshot's updatedAt. A retry of an unchanged snapshot adds a second entry, because the first
// attempt may still land on Drive after the retry was confirmed. Device-local (settings only),
// newest last; a multiset, so equal entries are kept.
export const MAX_PENDING_PUSH_STAMPS = 5;

const stampList = (list) => (Array.isArray(list) ? list.filter((s) => typeof s === 'string') : []);

export function isPendingStamp(list, stamp) {
  return stampList(list).includes(stamp);
}

// Remembers one upload attempt right before it starts. Drops the oldest entries beyond the cap.
export function addPendingStamp(list, stamp) {
  return [...stampList(list), stamp].slice(-MAX_PENDING_PUSH_STAMPS);
}

// Removes ONE entry of the stamp (the newest): an upload of it was confirmed, or the sync saw that
// snapshot in a Drive version not yet accounted for (isUnaccountedRemote()). Every other entry stays until the cap or an epoch change, because neither
// says whether another attempt (an older snapshot, or an earlier attempt of the same one) is still
// on its way to Drive.
export function dropPendingStamp(list, stamp) {
  const next = stampList(list);
  const i = next.lastIndexOf(stamp);
  if (i !== -1) next.splice(i, 1);
  return next;
}
