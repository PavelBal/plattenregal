// Three-way Drive sync decision (pure, no I/O).
//
// The baseline is the state of the last successful sync: the Drive modifiedTime of catalog.json
// and the local catalog.updatedAt. localDirty / remoteChanged compare against it.

// Whether the decision needs the downloaded remote catalog. Without it, pass remoteHasItems and
// sameUpdatedAt as null to decideSyncAction().
export function needsRemoteCatalog({ hasBaseline, localDirty, remoteExists, remoteChanged, localHasItems }) {
  return Boolean(remoteExists && (!hasBaseline || remoteChanged || (localDirty && !localHasItems)));
}

// Returns 'init-push' | 'pull' | 'push' | 'conflict' | 'noop' | 'adopt-baseline'.
// remoteHasItems / sameUpdatedAt are null when the remote catalog was not downloaded; a branch
// that needs one of them and gets null answers 'conflict' (never an unchecked push or pull).
export function decideSyncAction({
  hasBaseline,
  localDirty,
  remoteExists,
  remoteChanged,
  localHasItems,
  remoteHasItems = null,
  sameUpdatedAt = null
}) {
  const unknown = (v) => v === null || v === undefined;
  if (!remoteExists) return 'init-push';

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
