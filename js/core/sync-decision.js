// Three-way Drive sync decision (pure, no I/O).
//
// The baseline is the state of the last successful sync: the Drive modifiedTime of catalog.json
// and the local catalog.updatedAt. localDirty / remoteChanged compare against it.
//
// Returns 'init-push' | 'pull' | 'push' | 'conflict' | 'noop' | 'adopt-baseline'.
// remoteHasItems and sameUpdatedAt are only read where the remote catalog was downloaded:
// without a baseline, and for an empty local catalog that would otherwise be pushed.
export function decideSyncAction({
  hasBaseline,
  localDirty,
  remoteExists,
  remoteChanged,
  localHasItems,
  remoteHasItems,
  sameUpdatedAt
}) {
  if (!remoteExists) return 'init-push';

  if (!hasBaseline) {
    // First connect, upgrade, or after "Trennen"/account switch: compare the catalogs themselves.
    if (!localHasItems) return 'pull';
    if (!remoteHasItems) return 'push';
    if (sameUpdatedAt) return 'adopt-baseline';
    return 'conflict';
  }

  if (!localDirty) return remoteChanged ? 'pull' : 'noop';
  if (remoteChanged) return 'conflict';
  // An emptied local catalog never replaces a non-empty Drive catalog without asking.
  if (!localHasItems && remoteHasItems) return 'conflict';
  return 'push';
}
