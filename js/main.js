import { createEmptyCatalog, createDemoCatalog } from './schema.js';
import { LocalStorageAdapter } from './storage/storage-interface.js';
import { GoogleDriveAdapter, SyncConflictError } from './storage/google-drive-adapter.js';
import { applySorting } from './core/sorting-engine.js';
import { decideSyncAction, needsRemoteCatalog, conflictReason } from './core/sync-decision.js';
import { exportCatalogJson, exportActiveViewMarkdown, readImportedJsonFile } from './services/export-service.js';
import { renderSortingsBar, renderGenreFilterOptions, renderCatalog, escapeHtml } from './ui/catalog-view.js';
import { setupMediaModal } from './ui/media-modal.js';
import { setupShelfEditor } from './ui/shelf-editor.js';
import { setupSortManager } from './ui/sort-manager.js';
import { setupSettingsModal } from './ui/settings-modal.js';

const localStore = new LocalStorageAdapter();
const driveAdapter = new GoogleDriveAdapter();

const state = {
  settings: localStore.loadSettings(),
  catalog: localStore.loadCatalog() || createEmptyCatalog(),
  filters: {
    search: '',
    format: 'all',
    genre: 'all'
  },
  syncStatus: 'local', // local | ok | busy | warn
  syncLabel: 'Lokal'
};

// Runtime ObjectURL cache for binary covers
const coverObjectUrls = new Map();
let syncDebounceTimer = null;
let pendingConflictRemote = null; // remote payload shown in the conflict dialog
let pendingConflictSession = 0; // driveSessionId when the conflict dialog was filled
let syncLock = Promise.resolve(); // serializes syncs and the conflict dialog's actions
let queuedSyncRun = null; // { interactive, promise } of a sync waiting for the lock
let autoSyncAfterDialog = false; // an automatic sync waits for the open dialogs to close
let manualRecheckSession = null; // driveSessionId of a conflict choice waiting for dialogs to close
let conflictChoicePending = false; // a conflict choice waits for the sync lock
let lastAutoSyncAt = 0;
const AUTO_SYNC_MIN_INTERVAL_MS = 60 * 1000;
const MAX_SYNC_ATTEMPTS = 3;

// Apply initial theme & view mode
document.documentElement.dataset.theme = state.settings.theme || 'dark';
driveAdapter.init(state.settings.googleClientId);

// --- Toast Notifications ---
function notify(message, type = 'info') {
  const container = document.getElementById('toast-container');
  const el = document.createElement('div');
  el.className = `toast toast-${type}`;
  el.textContent = message;
  container.appendChild(el);
  setTimeout(() => el.remove(), 4200);
}

// --- Sync Status Indicator ---
function setSyncIndicator(status, label) {
  state.syncStatus = status;
  state.syncLabel = label;
  const pill = document.getElementById('btn-sync-status');
  const lbl = document.getElementById('sync-status-label');
  pill.className = `sync-pill sync-${status}`;
  lbl.textContent = label;
}

// Settings that link this device to one Drive account's files. Reset when the account changes.
// lastRemoteModifiedTime + lastSyncedLocalUpdatedAt form the sync baseline; clearing them makes
// the next sync compare the catalogs themselves.
const DRIVE_LINK_FIELDS = [
  'driveFileId',
  'driveFolderId',
  'driveCoversFolderId',
  'lastRemoteModifiedTime',
  'lastSyncedLocalUpdatedAt'
];

// Incremented when the Drive link ends ("Trennen") or moves to another account. A sync that
// started under an older session drops its results: no settings, catalog or badge updates.
let driveSessionId = 0;

// Drive is linked on this device, but the token is gone (expired, missing after a relaunch, or
// rejected with 401). A catalog file ID or a stored account hint counts as a link: the hint is
// saved right after sign-in, even when the first sync then fails. "Trennen" clears both.
function needsDriveReconnect() {
  return Boolean(
    state.settings.googleClientId &&
    (state.settings.driveFileId || state.settings.driveAccountHint) &&
    !driveAdapter.isConnected()
  );
}

// The only writer of the idle badge state (connected / reconnect / disconnected / local).
// Busy, conflict and error states are set by the sync code itself.
function refreshSyncBadge() {
  if (driveAdapter.isConnected()) {
    setSyncIndicator('ok', 'Drive aktiv');
  } else if (needsDriveReconnect()) {
    setSyncIndicator('warn', 'Neu verbinden');
  } else if (state.settings.googleClientId) {
    setSyncIndicator('local', 'Drive getrennt');
  } else {
    setSyncIndicator('local', 'Lokal');
  }
}

// --- Cover Resolver (Official URL -> Local Cache -> Google Drive Private Cover) ---
async function resolveCoverUrl(item) {
  if (item.coverUrl) return item.coverUrl;
  if (coverObjectUrls.has(item.id)) return coverObjectUrls.get(item.id);

  // 1. Check local Browser Cache Storage
  const localBlob = await localStore.getCoverBlob(item.id);
  if (localBlob) {
    const url = URL.createObjectURL(localBlob);
    coverObjectUrls.set(item.id, url);
    return url;
  }

  // 2. Fetch private cover from Google Drive if available & connected
  if (item.coverDriveFileId && driveAdapter.isConnected()) {
    try {
      const blob = await driveAdapter.downloadCover(item.coverDriveFileId);
      await localStore.saveCoverBlob(item.id, blob);
      const url = URL.createObjectURL(blob);
      coverObjectUrls.set(item.id, url);
      return url;
    } catch (err) {
      if (err.message === 'AUTH_EXPIRED') {
        refreshSyncBadge();
      } else {
        console.warn(`Cover für ${item.id} konnte nicht von Drive geladen werden:`, err);
      }
    }
  }

  return null;
}

// --- Filtering & Rendering ---
function getFilteredItems() {
  const q = state.filters.search.trim().toLowerCase();
  return state.catalog.items.filter((item) => {
    if (state.filters.format !== 'all' && item.format !== state.filters.format) return false;
    if (state.filters.genre !== 'all' && item.genre !== state.filters.genre) return false;
    if (!q) return true;
    const hay = [
      item.artist,
      item.title,
      item.genre,
      item.label,
      item.catalogNumber,
      item.notes,
      ...(item.subgenres || []),
      ...(item.tags || []),
      String(item.year || '')
    ]
      .join(' ')
      .toLowerCase();
    return hay.includes(q);
  });
}

function getActiveSorting() {
  return (
    state.catalog.sortings.find((s) => s.id === state.catalog.activeSortingId) ||
    state.catalog.sortings[0]
  );
}

function renderAll() {
  const activeSorting = getActiveSorting();
  const filtered = getFilteredItems();
  const isFiltered =
    Boolean(state.filters.search.trim()) ||
    state.filters.format !== 'all' ||
    state.filters.genre !== 'all';

  renderSortingsBar({
    catalog: state.catalog,
    onSelectSorting: (sortId) => {
      state.catalog.activeSortingId = sortId;
      persistCatalog({ triggerSync: true });
      renderAll();
    }
  });

  renderGenreFilterOptions(state.catalog.items, state.filters.genre);

  const groups = applySorting(state.catalog, activeSorting, filtered);
  renderCatalog({
    catalog: state.catalog,
    groups,
    viewMode: state.settings.viewMode || 'grid',
    isFiltered,
    resolveCoverUrl,
    onOpenItem: (id) => mediaModal.open(id),
    onOpenAdd: () => mediaModal.open(null),
    onLoadDemo: loadDemoData,
    onOpenShelfEditor: () => shelfEditor.open()
  });

  // Update view toggle active buttons
  document.getElementById('btn-view-grid').classList.toggle('active', state.settings.viewMode !== 'list');
  document.getElementById('btn-view-list').classList.toggle('active', state.settings.viewMode === 'list');
}

// --- Persistence & Google Drive Sync ---
function persistCatalog({ triggerSync = true } = {}) {
  state.catalog.updatedAt = new Date().toISOString();
  state.catalog.revision = (state.catalog.revision || 0) + 1;
  localStore.saveCatalog(state.catalog);

  if (!driveAdapter.isConnected()) {
    // The edit is saved locally; if the token is gone, the badge shows that it is not reaching Drive.
    refreshSyncBadge();
    return;
  }
  if (triggerSync && state.settings.autoSync) {
    clearTimeout(syncDebounceTimer);
    setSyncIndicator('busy', 'Synchronisiere…');
    // A full sync, not a bare push: it applies the same guards (conflict, emptied catalog).
    syncDebounceTimer = setTimeout(() => {
      syncWithDrive({ interactive: false });
    }, 1400);
  }
}

function updateSettings(patch) {
  state.settings = { ...state.settings, ...patch };
  localStore.saveSettings(state.settings);
  driveAdapter.init(state.settings.googleClientId);
}

function formatMediaCount(n) {
  return n === 1 ? '1 Medium' : `${n} Medien`;
}

// Offline, DNS or blocked requests: fetch() rejects with a TypeError ("Failed to fetch",
// "NetworkError when attempting to fetch resource.", "Load failed").
function isNetworkError(err) {
  return err instanceof TypeError && /fetch|network|load failed/i.test(err.message || '');
}

// Shared by push and pull. Conflicts are handled by the caller before this.
// silent: automatic run; no toast for an expired session or a missing connection.
function handleDriveError(err, { silent = false } = {}) {
  if (err?.message === 'AUTH_EXPIRED') {
    refreshSyncBadge();
    if (!silent) notify('Google-Sitzung abgelaufen. Bitte kurz neu verbinden.', 'error');
    return;
  }
  if (isNetworkError(err)) {
    setSyncIndicator('warn', 'Offline');
    if (!silent) notify('Keine Verbindung zu Google Drive.', 'error');
    return;
  }
  setSyncIndicator('warn', 'Sync-Fehler');
  notify(err?.message || String(err), 'error');
}

async function uploadMissingLocalCovers(session = driveSessionId) {
  if (!driveAdapter.isConnected()) return;
  let changed = false;
  for (const item of state.catalog.items) {
    if (session !== driveSessionId) return;
    if (!item.coverUrl && item.hasLocalCover && !item.coverDriveFileId) {
      const blob = await localStore.getCoverBlob(item.id);
      if (blob && session === driveSessionId) {
        try {
          const driveId = await driveAdapter.uploadCover(item.id, blob, { cached: state.settings });
          if (session !== driveSessionId) return;
          item.coverDriveFileId = driveId;
          changed = true;
        } catch (err) {
          console.warn('Eigenfoto konnte nicht auf Drive hochgeladen werden:', err);
        }
      }
    }
  }
  if (changed) {
    localStore.saveCatalog(state.catalog);
  }
}

// The sync baseline: Drive modifiedTime and local catalog.updatedAt after a successful sync.
function recordBaseline(remoteModifiedTime, localUpdatedAt) {
  updateSettings({ lastRemoteModifiedTime: remoteModifiedTime, lastSyncedLocalUpdatedAt: localUpdatedAt });
}

// Uploads the local catalog and records the baseline on success. Never forced: pushCatalog()
// compares the remote modifiedTime with expectedRemoteModifiedTime (the remote state the caller
// decided on). Shows a conflict and reports errors itself (an expired token surfaces as
// AUTH_EXPIRED before any request); the success badge and toast come from reportPushed().
// decisionStamp: the local updatedAt the caller decided on; a newer one returns 'retry'.
// Returns 'ok' (uploaded), 'retry' (catalog changed since the decision, nothing uploaded) or
// null (conflict shown, error reported, or the Drive link changed meanwhile).
async function pushToDrive({ silent = false, expectedRemoteModifiedTime, decisionStamp } = {}) {
  const session = driveSessionId;
  setSyncIndicator('busy', 'Synchronisiere…');
  try {
    await uploadMissingLocalCovers(session);
    // After "Trennen" or an account switch the token and settings belong to another link:
    // this push must not write the catalog there.
    if (session !== driveSessionId) return null;
    // Snapshot: an edit made during the upload keeps the catalog dirty for the next sync.
    const snapshot = JSON.parse(JSON.stringify(state.catalog));
    if (decisionStamp !== undefined && snapshot.updatedAt !== decisionStamp) return 'retry';
    const cached = { ...state.settings, lastRemoteModifiedTime: expectedRemoteModifiedTime };
    const res = await driveAdapter.pushCatalog(snapshot, { cached });
    if (session !== driveSessionId) return null;
    updateSettings({ driveFileId: res.fileId, driveFolderId: res.folderId, driveCoversFolderId: res.coversFolderId });
    recordBaseline(res.modifiedTime, snapshot.updatedAt);
    return 'ok';
  } catch (err) {
    if (session !== driveSessionId) return null;
    if (err instanceof SyncConflictError) {
      showConflict(err.remotePayload, 'remote-changed', { automatic: silent });
    } else {
      handleDriveError(err, { silent });
    }
    return null;
  }
}

// Replaces the local catalog with the downloaded one and records the baseline. Uses saveCatalog
// (not persistCatalog) so updatedAt stays equal to the remote one and no auto-push is scheduled.
function applyRemoteCatalog(remote) {
  clearTimeout(syncDebounceTimer);
  state.catalog = remote.catalog;
  localStore.saveCatalog(state.catalog);
  updateSettings({ driveFileId: remote.fileId, driveFolderId: remote.folderId, driveCoversFolderId: remote.coversFolderId });
  recordBaseline(remote.modifiedTime, remote.catalog.updatedAt);
  renderAll();
}

// Final success states of a sync or a conflict choice.
function reportPulled() {
  setSyncIndicator('ok', 'Synchronisiert');
  notify(`Katalog von Google Drive aktualisiert (${formatMediaCount(state.catalog.items.length)}).`, 'success');
}

function reportPushed({ created = false, toast = true } = {}) {
  setSyncIndicator('ok', 'Synchronisiert');
  if (created) {
    notify('Ordner /Plattenregal/catalog.json auf Google Drive angelegt.', 'success');
  } else if (toast) {
    notify('Katalog auf Google Drive gespeichert.', 'success');
  }
}

function isAnyDialogOpen(exceptId = null) {
  return [...document.querySelectorAll('dialog[open]')].some((d) => d.id !== exceptId);
}

// An automatic run never opens the conflict dialog on top of another dialog: it runs again when
// that dialog closes. An open conflict dialog is updated in place. A conflict found by a sync that
// ran before a pending conflict choice is dropped: the choice decides.
function showConflict(remotePayload, reason, { automatic = false } = {}) {
  if (conflictChoicePending) return;
  setSyncIndicator('warn', 'Abgleich nötig');
  if (automatic && isAnyDialogOpen('conflict-modal')) {
    autoSyncAfterDialog = true;
    return;
  }
  openConflictModal(remotePayload, reason);
}

// Runs one task at a time: syncs and the conflict dialog's actions.
function withSyncLock(task) {
  const run = syncLock.then(task);
  syncLock = run.catch(() => {});
  return run;
}

// Three-way sync against the baseline of the last successful sync (see js/core/sync-decision.js).
// Calls arriving while a sync waits for its turn share that sync's promise, so every caller
// sees the final state.
function syncWithDrive({ interactive = false } = {}) {
  if (queuedSyncRun) {
    queuedSyncRun.interactive = queuedSyncRun.interactive || interactive;
    return queuedSyncRun.promise;
  }
  const entry = { interactive };
  queuedSyncRun = entry;
  entry.promise = withSyncLock(async () => {
    if (queuedSyncRun === entry) queuedSyncRun = null;
    for (let attempt = 0; attempt < MAX_SYNC_ATTEMPTS; attempt++) {
      if ((await runSync({ interactive: entry.interactive })) !== 'retry') return;
    }
    // Edits keep arriving during the sync; the debounced sync of the latest one follows.
    refreshSyncBadge();
  });
  return entry.promise;
}

// One sync pass. Returns 'retry' when a local edit made during the pass invalidates its decision.
async function runSync({ interactive }) {
  if (!driveAdapter.isConnected()) {
    refreshSyncBadge();
    if (interactive) notify('Bitte zuerst mit Google Drive verbinden.', 'error');
    return undefined;
  }
  const automatic = !interactive;
  const session = driveSessionId;
  const stale = () => session !== driveSessionId;
  setSyncIndicator('busy', 'Prüfe Drive…');
  try {
    const remote = await driveAdapter.getRemoteState(state.settings);
    if (stale()) return undefined;
    // IDs may be cached right away; the baseline only after a successful pull or push.
    updateSettings({
      driveFolderId: remote.folderId,
      driveCoversFolderId: remote.coversFolderId,
      driveFileId: remote.fileId
    });

    const { lastRemoteModifiedTime, lastSyncedLocalUpdatedAt } = state.settings;
    const localStamp = state.catalog.updatedAt;
    const input = {
      hasBaseline: Boolean(lastRemoteModifiedTime && lastSyncedLocalUpdatedAt),
      localDirty: localStamp !== lastSyncedLocalUpdatedAt,
      remoteExists: remote.exists,
      remoteChanged: remote.modifiedTime !== lastRemoteModifiedTime,
      localHasItems: state.catalog.items.length > 0
    };
    // Download only when the decision needs the content; the no-op path stays metadata-only.
    let remoteCatalog = null;
    if (needsRemoteCatalog(input)) {
      remoteCatalog = await driveAdapter.downloadCatalog(remote.fileId);
      if (stale()) return undefined;
      // The file may have changed after its metadata was read: then the content does not belong
      // to remote.modifiedTime, which would become the baseline. Read both again.
      const after = await driveAdapter.getFileMetadata(remote.fileId).catch((err) => {
        if (err?.status === 404) return null;
        throw err;
      });
      if (stale()) return undefined;
      if (!after || after.trashed || after.modifiedTime !== remote.modifiedTime) return 'retry';
    }
    const remotePayload = { ...remote, catalog: remoteCatalog };
    const remoteHasItems = remoteCatalog ? remoteCatalog.items.length > 0 : null;
    const action = decideSyncAction({
      ...input,
      remoteHasItems,
      sameUpdatedAt: remoteCatalog ? remoteCatalog.updatedAt === localStamp : null
    });

    switch (action) {
      case 'adopt-baseline':
        recordBaseline(remote.modifiedTime, localStamp);
      // falls through
      case 'noop':
        setSyncIndicator('ok', 'Synchronisiert');
        if (interactive) notify('Bereits auf dem neuesten Stand.', 'success');
        return undefined;
      case 'pull':
        // A local edit made while loading: decide again (now a conflict).
        if (state.catalog.updatedAt !== localStamp) return 'retry';
        // An open dialog (e.g. the editor) keeps its state: pull once it is closed.
        if (automatic && isAnyDialogOpen()) {
          autoSyncAfterDialog = true;
          refreshSyncBadge();
          return undefined;
        }
        applyRemoteCatalog(remotePayload);
        reportPulled();
        return undefined;
      case 'conflict':
        showConflict(remotePayload, conflictReason({ ...input, remoteHasItems }), { automatic });
        return undefined;
      case 'push':
      case 'init-push': {
        const outcome = await pushToDrive({
          silent: automatic,
          expectedRemoteModifiedTime: remote.modifiedTime,
          decisionStamp: localStamp
        });
        if (outcome === 'retry') return 'retry';
        if (outcome === 'ok') reportPushed({ created: action === 'init-push', toast: interactive });
        return undefined;
      }
      default:
        return undefined;
    }
  } catch (err) {
    if (stale()) return undefined;
    handleDriveError(err, { silent: automatic });
    return undefined;
  }
}

// --- Drive connection (sign-in, account hint, badge) ---
// Kept apart from the sync internals: after sign-in it only hands over to syncWithDrive().
// Must run directly from a click: signIn() opens the GIS popup before the first await.
let connecting = false;

async function connectDrive({ prompt = '' } = {}) {
  if (connecting) return; // ignore a second tap while the sign-in popup is pending
  connecting = true;
  try {
    const switchingAccount = prompt === 'select_account';
    const previousHint = state.settings.driveAccountHint || '';
    try {
      await driveAdapter.signIn({ prompt, loginHint: switchingAccount ? '' : previousHint });
    } catch (err) {
      refreshSyncBadge();
      notify(err.message, 'error');
      return;
    }
    const session = driveSessionId;
    const email = await driveAdapter.getAccountEmail();
    if (session !== driveSessionId) return; // "Trennen" while the email was loading
    if (!driveAdapter.isConnected()) {
      // getAccountEmail() hit a 401
      handleDriveError(new Error('AUTH_EXPIRED'), { silent: false });
      return;
    }
    // Another account's file and folder IDs would fail with 404: forget them before syncing.
    // Reset when the account differs, or cannot be confirmed as the same one: IDs without a
    // stored hint (settings from older versions) or an account picker without a known email.
    // The same account finds its files by name again. An unknown email on a plain reconnect
    // keeps the IDs, because the email lookup may never work under the drive.file scope.
    const hasLinkIds = Boolean(
      state.settings.driveFileId || state.settings.driveFolderId || state.settings.driveCoversFolderId
    );
    const accountChanged =
      (email && previousHint && email.toLowerCase() !== previousHint.toLowerCase()) ||
      (email && !previousHint && hasLinkIds) ||
      (switchingAccount && (!email || !previousHint));
    const patch = { driveAccountHint: email || (switchingAccount ? '' : previousHint) };
    if (accountChanged) {
      driveSessionId++;
      for (const field of DRIVE_LINK_FIELDS) patch[field] = null;
    }
    updateSettings(patch);
    await syncWithDrive({ interactive: true });
  } finally {
    connecting = false;
  }
}

// Startup, resume and a deferred automatic sync: only with a valid token and auto-sync on.
function maybeAutoSync() {
  if (!state.settings.autoSync || !driveAdapter.isConnected()) return false;
  lastAutoSyncAt = Date.now();
  syncWithDrive({ interactive: false });
  return true;
}

// Called when the app comes back to the foreground. The token may have expired meanwhile.
// Syncs at most once per minute. With a dialog open (an open editor keeps its state) the sync
// is deferred and runs when the last dialog closes; lastAutoSyncAt is set when it starts.
function onAppResume() {
  // Safety reset: a GIS popup that never calls back must not block further taps for the session.
  connecting = false;
  const due = Date.now() - lastAutoSyncAt >= AUTO_SYNC_MIN_INTERVAL_MS;
  if (due && isAnyDialogOpen() && state.settings.autoSync && driveAdapter.isConnected()) {
    autoSyncAfterDialog = true;
    return;
  }
  if (due && maybeAutoSync()) return;
  // Also replaces a stale warn state such as "Sync-Fehler"; a running operation sets its own.
  if (state.syncStatus !== 'busy' && !driveAdapter.isConnected()) {
    refreshSyncBadge();
  }
}

const conflictReasonEl = document.getElementById('conflict-reason');
const CONFLICT_REMOTE_CHANGED_HTML = conflictReasonEl.innerHTML; // static text from index.html

// reason: 'remote-changed' | 'local-emptied' | 'no-baseline' (see conflictReason()).
function openConflictModal(remotePayload, reason = 'remote-changed') {
  pendingConflictRemote = remotePayload;
  pendingConflictSession = driveSessionId;
  const dialog = document.getElementById('conflict-modal');
  const summary = document.getElementById('conflict-summary');
  const localDate = new Date(state.catalog.updatedAt).toLocaleString('de-DE');
  const remoteDate = new Date(remotePayload.catalog.updatedAt).toLocaleString('de-DE');
  const remoteCount = remotePayload.catalog.items.length;

  if (reason === 'local-emptied') {
    conflictReasonEl.textContent =
      `Der Katalog auf diesem Gerät ist leer, auf Google Drive ${remoteCount === 1 ? 'liegt' : 'liegen'} ${formatMediaCount(remoteCount)}.`;
  } else if (reason === 'no-baseline') {
    conflictReasonEl.textContent =
      'Dieses Gerät wurde noch nicht mit Google Drive abgeglichen, und die Kataloge unterscheiden sich.';
  } else {
    conflictReasonEl.innerHTML = CONFLICT_REMOTE_CHANGED_HTML;
  }
  // For an emptied local catalog, taking the Drive version is the expected choice.
  const preferRemote = reason === 'local-emptied';
  const btnRemote = document.getElementById('btn-conflict-remote');
  const btnLocal = document.getElementById('btn-conflict-local');
  btnRemote.classList.toggle('btn-primary', preferRemote);
  btnRemote.classList.toggle('btn-secondary', !preferRemote);
  btnLocal.classList.toggle('btn-primary', !preferRemote);
  btnLocal.classList.toggle('btn-secondary', preferRemote);

  summary.innerHTML = `
    <div><strong>Lokal:</strong> ${formatMediaCount(state.catalog.items.length)} (Stand: ${escapeHtml(localDate)})</div>
    <div><strong>Google Drive:</strong> ${formatMediaCount(remoteCount)} (Stand: ${escapeHtml(remoteDate)})</div>
  `;
  if (!dialog.open) dialog.showModal();
}

// Takes the remote shown in the dialog, closes the dialog and runs the choice under the sync
// lock, after any running sync. Nothing runs when the Drive link changed since ("Trennen",
// account switch): such a choice must not write the old IDs back. The action gets the local
// updatedAt of the moment of the choice and the dialogs that were open under the conflict dialog
// (e.g. Settings, for "Mit Google verbinden" or "Jetzt synchronisieren").
function runConflictChoice(action) {
  const remote = pendingConflictRemote;
  const session = pendingConflictSession;
  const choiceStamp = state.catalog.updatedAt;
  const dialogsAtChoice = openDialogIds();
  pendingConflictRemote = null;
  document.getElementById('conflict-modal').close();
  if (!remote || session !== driveSessionId) {
    refreshSyncBadge();
    return;
  }
  conflictChoicePending = true;
  withSyncLock(async () => {
    // Every sync queued before this choice has finished; conflicts found from here on count.
    conflictChoicePending = false;
    if (session === driveSessionId) await action(remote, choiceStamp, dialogsAtChoice);
  });
}

function openDialogIds() {
  return new Set([...document.querySelectorAll('dialog[open]')].map((d) => d.id).filter((id) => id !== 'conflict-modal'));
}

// Both choices record the baseline once their action succeeded. Closing the dialog without a
// choice (Escape, Back) records nothing, so the next sync finds the same conflict again.
document.getElementById('btn-conflict-remote').addEventListener('click', () => {
  runConflictChoice((remote, choiceStamp, dialogsAtChoice) => {
    // An editor (or other dialog) opened while the choice waited for a sync keeps its state:
    // check again once the last dialog closes, also with auto-sync off (the user asked).
    // Dialogs that were already open under the conflict dialog do not count.
    if ([...openDialogIds()].some((id) => !dialogsAtChoice.has(id))) {
      manualRecheckSession = driveSessionId;
      setSyncIndicator('warn', 'Abgleich nötig');
      return;
    }
    // Edited while the choice waited: never discard that work silently, ask again.
    if (state.catalog.updatedAt !== choiceStamp) {
      showConflict(remote, 'remote-changed');
      return;
    }
    applyRemoteCatalog(remote);
    setSyncIndicator('ok', 'Synchronisiert');
    notify('Google-Drive-Version übernommen.', 'success');
  });
});

// Uploads only over the remote version shown in the dialog; a newer one raises a new conflict.
// Uploads the catalog as it is when the choice runs, so edits made while it waited are kept.
document.getElementById('btn-conflict-local').addEventListener('click', () => {
  runConflictChoice(async (remote) => {
    if ((await pushToDrive({ silent: false, expectedRemoteModifiedTime: remote.modifiedTime })) === 'ok') {
      reportPushed();
    }
  });
});

function loadDemoData() {
  if (state.catalog.items.length > 0 && !confirm('Demo-Sammlung laden? Aktuelle Einträge werden ersetzt.')) {
    return;
  }
  state.catalog = createDemoCatalog();
  persistCatalog({ triggerSync: true });
  renderAll();
  notify('Demo-Sammlung geladen.', 'success');
}

// --- Initialize Modals ---
const mediaModal = setupMediaModal({
  getState: () => ({ catalog: state.catalog, settings: state.settings }),
  resolveCoverUrl,
  notify,
  onSaveItem: async ({ item, isNew, targetShelfSectionId, pendingPhotoBlob, previousDriveCoverId, removedCover }) => {
    // Handle local photo storage
    if (pendingPhotoBlob) {
      await localStore.saveCoverBlob(item.id, pendingPhotoBlob);
      if (coverObjectUrls.has(item.id)) {
        URL.revokeObjectURL(coverObjectUrls.get(item.id));
        coverObjectUrls.delete(item.id);
      }
      // Drop the old Drive file ID until the new photo is actually uploaded; otherwise an
      // offline save would keep pointing at the stale Drive photo and never re-upload it.
      // uploadMissingLocalCovers() later finds the existing <id>.jpg by name and overwrites it.
      item.coverDriveFileId = null;
      if (driveAdapter.isConnected()) {
        try {
          item.coverDriveFileId = await driveAdapter.uploadCover(item.id, pendingPhotoBlob, {
            cached: state.settings,
            existingDriveFileId: previousDriveCoverId
          });
        } catch (err) {
          console.warn('Cover-Upload auf Drive verzögert:', err);
        }
      }
    } else if (removedCover) {
      await localStore.deleteCoverBlob(item.id);
      if (coverObjectUrls.has(item.id)) {
        URL.revokeObjectURL(coverObjectUrls.get(item.id));
        coverObjectUrls.delete(item.id);
      }
      if (previousDriveCoverId && driveAdapter.isConnected()) {
        driveAdapter.deleteCover(previousDriveCoverId);
      }
    }

    if (isNew) {
      state.catalog.items.push(item);
    } else {
      const idx = state.catalog.items.findIndex((i) => i.id === item.id);
      if (idx !== -1) state.catalog.items[idx] = item;
    }

    // Update shelf placement
    state.catalog.shelf.sections.forEach((sec) => {
      sec.itemIds = sec.itemIds.filter((id) => id !== item.id);
    });
    if (targetShelfSectionId) {
      const sec = state.catalog.shelf.sections.find((s) => s.id === targetShelfSectionId);
      if (sec) sec.itemIds.push(item.id);
    }

    persistCatalog({ triggerSync: true });
    renderAll();
    notify(isNew ? 'Medium hinzugefügt.' : 'Änderungen gespeichert.', 'success');
  },
  onDeleteItem: async (id) => {
    const existing = state.catalog.items.find((i) => i.id === id);
    state.catalog.items = state.catalog.items.filter((i) => i.id !== id);
    state.catalog.shelf.sections.forEach((sec) => {
      sec.itemIds = sec.itemIds.filter((x) => x !== id);
    });
    state.catalog.sortings.forEach((s) => {
      if (s.type === 'ai' && Array.isArray(s.groups)) {
        s.groups.forEach((g) => {
          g.itemIds = g.itemIds.filter((x) => x !== id);
        });
      }
    });
    // Committed (new updatedAt) before the cover cleanup is awaited, so a sync that loads
    // meanwhile sees the deletion instead of replacing it with a pull.
    persistCatalog({ triggerSync: true });
    renderAll();
    notify('Medium gelöscht.');
    await localStore.deleteCoverBlob(id);
    if (existing?.coverDriveFileId && driveAdapter.isConnected()) {
      driveAdapter.deleteCover(existing.coverDriveFileId);
    }
  }
});

const shelfEditor = setupShelfEditor({
  getState: () => ({ catalog: state.catalog }),
  notify,
  onUpdateShelf: (newSections) => {
    state.catalog.shelf.sections = newSections;
    persistCatalog({ triggerSync: true });
    renderAll();
  }
});

const sortManager = setupSortManager({
  getState: () => ({ catalog: state.catalog, settings: state.settings }),
  notify,
  onSaveSorting: (sorting, activate) => {
    const idx = state.catalog.sortings.findIndex((s) => s.id === sorting.id);
    if (idx !== -1) {
      state.catalog.sortings[idx] = sorting;
    } else {
      state.catalog.sortings.push(sorting);
    }
    if (activate) state.catalog.activeSortingId = sorting.id;
    persistCatalog({ triggerSync: true });
    renderAll();
  },
  onDeleteSorting: (id) => {
    state.catalog.sortings = state.catalog.sortings.filter((s) => s.id !== id || s.builtin);
    if (state.catalog.activeSortingId === id) {
      state.catalog.activeSortingId = 'builtin-shelf';
    }
    persistCatalog({ triggerSync: true });
    renderAll();
  },
  onSelectSorting: (id) => {
    state.catalog.activeSortingId = id;
    persistCatalog({ triggerSync: true });
    renderAll();
  },
  onUpdateShelf: (newSections) => {
    state.catalog.shelf.sections = newSections;
    persistCatalog({ triggerSync: true });
    renderAll();
  }
});

const settingsModal = setupSettingsModal({
  getState: () => ({
    settings: state.settings,
    driveConnected: driveAdapter.isConnected(),
    driveNeedsReconnect: needsDriveReconnect()
  }),
  notify,
  onUpdateSettings: (patch) => {
    const previousClientId = state.settings.googleClientId;
    updateSettings(patch);
    if (state.settings.googleClientId !== previousClientId) refreshSyncBadge();
  },
  onConnectDrive: ({ connected = false } = {}) => connectDrive({ prompt: connected ? 'select_account' : '' }),
  onSyncNow: async () => {
    await syncWithDrive({ interactive: true });
  },
  onDisconnectDrive: () => {
    driveSessionId++;
    driveAdapter.signOut();
    // Unlink the device: the same account finds /Plattenregal/catalog.json by name on the next
    // connect; another account must not inherit these IDs.
    const unlink = { driveAccountHint: '' };
    for (const field of DRIVE_LINK_FIELDS) unlink[field] = null;
    updateSettings(unlink);
    refreshSyncBadge();
    notify('Google-Drive-Verbindung getrennt.');
  },
  onExportJson: () => exportCatalogJson(state.catalog),
  onExportMarkdown: () => {
    const active = getActiveSorting();
    const groups = applySorting(state.catalog, active, getFilteredItems());
    exportActiveViewMarkdown(state.catalog, groups, active.name);
  },
  onImportJsonFile: async (file) => {
    try {
      const imported = await readImportedJsonFile(file);
      if (!confirm(`${imported.items.length} Medien importieren und den lokalen Katalog ersetzen?`)) return;
      state.catalog = imported;
      persistCatalog({ triggerSync: true });
      renderAll();
      notify(`${imported.items.length} Medien importiert.`, 'success');
    } catch (err) {
      notify(`Import fehlgeschlagen: ${err.message}`, 'error');
    }
  },
  onToggleTheme: () => {
    const next = state.settings.theme === 'dark' ? 'light' : 'dark';
    document.documentElement.dataset.theme = next;
    updateSettings({ theme: next });
  },
  onLoadDemo: loadDemoData,
  // Resets this device: without a baseline the next sync takes the Drive catalog without asking.
  // Runs under the sync lock, so a push still in flight cannot record its baseline afterwards.
  // Edits made while it waited are not wiped without asking again.
  onClearLocal: ({ confirmAgain = () => true } = {}) => {
    const stamp = state.catalog.updatedAt;
    return withSyncLock(() => {
      if (state.catalog.updatedAt !== stamp && !confirmAgain()) return;
      clearLocalCatalog();
    });
  }
});

function clearLocalCatalog() {
  state.catalog = createEmptyCatalog();
  localStore.saveCatalog(state.catalog);
  recordBaseline(null, null);
  dropPendingConflict();
  renderAll();
  notify('Lokaler Katalog geleert.');
}

// A conflict shown or waiting for a dialog to close refers to a catalog that is gone: drop it,
// so none of its choices can upload the empty catalog. Without a baseline the next sync pulls.
function dropPendingConflict() {
  pendingConflictRemote = null;
  autoSyncAfterDialog = false;
  manualRecheckSession = null;
  const dialog = document.getElementById('conflict-modal');
  if (dialog.open) dialog.close();
  if (state.syncLabel === 'Abgleich nötig') refreshSyncBadge();
}

// --- Global Event Listeners ---
document.getElementById('btn-add-media').addEventListener('click', () => mediaModal.open(null));
document.getElementById('btn-open-settings').addEventListener('click', () => settingsModal.open());
document.getElementById('btn-edit-shelf').addEventListener('click', () => shelfEditor.open());
document.getElementById('btn-manage-sortings').addEventListener('click', () => sortManager.openSortManager());
document.getElementById('btn-ai-sort').addEventListener('click', () => sortManager.openAiSort());

document.getElementById('btn-sync-status').addEventListener('click', () => {
  if (driveAdapter.isConnected()) {
    syncWithDrive({ interactive: true });
  } else if (needsDriveReconnect()) {
    connectDrive({ prompt: '' });
  } else {
    settingsModal.open();
  }
});

document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible') onAppResume();
});

// Deferred work runs as soon as the last open dialog closes: a conflict choice that found a
// dialog open is checked again as a manual sync for the same Drive link (no auto-sync needed);
// an automatic sync that found a pull or a conflict runs again only with auto-sync on.
document.querySelectorAll('dialog').forEach((dialog) => {
  dialog.addEventListener('close', () => {
    if (isAnyDialogOpen()) return;
    const recheck = manualRecheckSession;
    manualRecheckSession = null;
    if (recheck !== null) {
      if (recheck === driveSessionId && driveAdapter.isConnected()) {
        autoSyncAfterDialog = false; // covered by this sync
        syncWithDrive({ interactive: true });
        return;
      }
      refreshSyncBadge(); // token expired or link changed meanwhile: not "Abgleich nötig"
    }
    if (!autoSyncAfterDialog) return;
    autoSyncAfterDialog = false;
    maybeAutoSync();
  });
});

// Close buttons for all <dialog> modals
document.querySelectorAll('[data-close-modal]').forEach((btn) => {
  btn.addEventListener('click', () => {
    const modal = document.getElementById(btn.dataset.closeModal);
    modal?.close();
  });
});

// Search & Filter controls
document.getElementById('search-input').addEventListener('input', (e) => {
  state.filters.search = e.target.value;
  renderAll();
});

document.querySelectorAll('#format-chips .chip').forEach((chip) => {
  chip.addEventListener('click', () => {
    document.querySelectorAll('#format-chips .chip').forEach((c) => c.classList.remove('active'));
    chip.classList.add('active');
    state.filters.format = chip.dataset.format;
    renderAll();
  });
});

document.getElementById('genre-filter').addEventListener('change', (e) => {
  state.filters.genre = e.target.value;
  renderAll();
});

document.getElementById('btn-view-grid').addEventListener('click', () => {
  updateSettings({ viewMode: 'grid' });
  renderAll();
});

document.getElementById('btn-view-list').addEventListener('click', () => {
  updateSettings({ viewMode: 'list' });
  renderAll();
});

// Keyboard shortcuts
document.addEventListener('keydown', (e) => {
  if (e.target.matches('input, textarea, select') || document.querySelector('dialog[open]')) return;
  if (e.key === '/') {
    e.preventDefault();
    document.getElementById('search-input').focus();
  } else if (e.key === 'n') {
    e.preventDefault();
    mediaModal.open(null);
  }
});

// Register Service Worker for offline PWA support
if ('serviceWorker' in navigator) {
  window.addEventListener('load', () => {
    navigator.serviceWorker.register('./sw.js').catch((err) => {
      console.warn('Service Worker Registrierung übersprungen:', err);
    });
  });
}

// Initial Render
refreshSyncBadge();
renderAll();
maybeAutoSync();
