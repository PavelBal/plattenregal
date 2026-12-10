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
// (an upload whose answer never arrived). Drive then holds this device's own earlier snapshot:
// 'adopt-own-upload' records it as the baseline and the caller decides again, which pushes newer
// local work instead of asking or pulling the older snapshot over it. null (not downloaded) or
// false only skips this adopt; it never leads to a conflict by itself.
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
  // Equal updatedAt keeps the plain adopt below (or the pull of an empty local catalog).
  if (remoteIsOwnUpload === true && sameUpdatedAt !== true) return 'adopt-own-upload';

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

// Why a 'conflict' was decided; selects the text of the conflict dialog.
// 'no-baseline' | 'local-emptied' | 'remote-changed'
export function conflictReason({ hasBaseline, localHasItems, remoteHasItems }) {
  if (!hasBaseline) return 'no-baseline';
  if (!localHasItems && remoteHasItems) return 'local-emptied';
  return 'remote-changed';
}

// Pending upload stamps: the updatedAt of every catalog snapshot this device sent to Drive whose
// upload was not confirmed. Device-local (settings only), newest last.
export const MAX_PENDING_PUSH_STAMPS = 5;

const stampList = (list) => (Array.isArray(list) ? list.filter((s) => typeof s === 'string') : []);

export function isPendingStamp(list, stamp) {
  return stampList(list).includes(stamp);
}

// Remembers a snapshot right before its upload. Drops the oldest beyond the cap.
export function addPendingStamp(list, stamp) {
  return [...dropPendingStamp(list, stamp), stamp].slice(-MAX_PENDING_PUSH_STAMPS);
}

// Removes one stamp: its upload was confirmed, or the sync saw that snapshot on Drive. Only that
// stamp goes; older ones stay until the cap or an epoch change, because seeing a newer snapshot
// says nothing about whether an older timed-out upload is still on its way to Drive.
export function dropPendingStamp(list, stamp) {
  return stampList(list).filter((s) => s !== stamp);
}
