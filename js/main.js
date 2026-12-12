import {
  createEmptyCatalog, createDemoCatalog, hasOwnCover, isCoverCurrent, isCoverPending, isOwnPendingCopy
} from './schema.js';
import { LocalStorageAdapter, effectiveGoogleClientId, googleClientIdSource } from './storage/storage-interface.js';
import { DRIVE_SCOPE, GoogleDriveAdapter, SyncConflictError } from './storage/google-drive-adapter.js';
import { applySorting } from './core/sorting-engine.js';
import {
  decideSyncAction,
  needsRemoteCatalog,
  conflictReason,
  addPendingStamp,
  dropPendingStamp,
  isPendingStamp,
  isUnaccountedRemote
} from './core/sync-decision.js';
import {
  PROBE_TIMEOUT_MS,
  PROBE_URL,
  abandoned,
  armed,
  autoReconnectBlocker,
  blocked,
  buildAuthUrl,
  clientKey,
  newState,
  normalizeMarker,
  parseAuthFragment,
  redirectUriFor,
  resolveAuthReturn,
  returned,
  started,
  unreturned
} from './core/drive-redirect.js';
import { exportCatalogJson, exportActiveViewMarkdown, readImportedJsonFile } from './services/export-service.js';
import {
  renderSortingsBar, renderGenreFilterOptions, renderCatalog, escapeHtml, fillEmptyCoverSlots
} from './ui/catalog-view.js';
import { setupMediaModal } from './ui/media-modal.js';
import { setupShelfEditor } from './ui/shelf-editor.js';
import { setupSortManager } from './ui/sort-manager.js';
import { setupSettingsModal } from './ui/settings-modal.js';
import {
  LANGUAGES, applyTranslations, formatDateTime, getLanguage, initLanguage, setLanguage, sortingName, t, tHtml
} from './i18n/i18n.js';

const localStore = new LocalStorageAdapter();
const driveAdapter = new GoogleDriveAdapter();

const storedCatalog = localStore.loadCatalog();
const initialSettings = localStore.loadSettings();
// Issue #30: at most one automatic reconnect trip per app session (this page load). Set when a
// trip leaves, when one came back (or never did) and on a tap sign-in.
let autoTripSpent = false;
// The answer of an automatic reconnect trip, taken out of the URL before anything else runs.
const authReturn = takeAuthReturn(initialSettings);
// The UI language (this device's choice, else the browser's) before anything renders or creates
// content: a new catalog's default sections are named in it.
initLanguage(initialSettings.language);
const state = {
  settings: initialSettings,
  catalog: storedCatalog || newEmptyCatalog(),
  filters: {
    search: '',
    format: 'all',
    genre: 'all'
  },
  syncStatus: 'local', // local | ok | busy | warn
  syncLabelKey: 'sync.local' // string catalog key of the badge label
};

// Runtime ObjectURL cache for own cover photos: itemId → { url, version }
const coverObjectUrls = new Map();
// Running Drive downloads of own photos: itemId → { key, promise }. Renders and the editor asking
// for the same photo version share one download.
const coverDownloads = new Map();
// Downloads that failed in this session (keys from coverDownloadKey()): renders do not retry them,
// the next sync that reaches Drive does (refreshOutdatedCovers()).
const coverDownloadFailures = new Set();
// New photos the Cache API could not store (Q38): itemId → { blob, version }. While the session
// lasts, a sync uploads them from here; cleared once uploaded, replaced, removed or dropped.
const sessionOnlyCovers = new Map();
// Items whose own photo the editor is saving or removing right now: a download or the prune
// neither overwrites nor deletes their cache entry.
const coverWritesInFlight = new Set();
// The last save of the live catalog failed (storage full or blocked): the catalog lives only in
// memory, so an automatic reconnect trip (a page load) must wait (CLAUDE.md invariant 6).
let catalogSaveFailed = false;
// JSON imports between the file choice and their end (the read and the confirm() can outlast Settings).
let importsInFlight = 0;
let syncDebounceTimer = null;
let syncLock = Promise.resolve(); // serializes syncs and the conflict dialog's choices
let queuedSyncRun = null; // { interactive, promise } of a sync waiting for the lock
// A fresh sync requested because a result could not be applied (Rule 2) or a resume found a
// dialog open. Runs when no editor dialog is open; interactive is OR-ed.
let pendingSync = null; // { interactive }
// The conflict shown in the dialog and the state it was decided on (Rule 3).
let pendingConflict = null; // { remote, reason, basis: { epoch, localStamp, remoteModifiedTime } }
let lastAutoSyncAt = 0;
const AUTO_SYNC_MIN_INTERVAL_MS = 60 * 1000;
const MAX_SYNC_ATTEMPTS = 3;

// Schema v3 moved the active sorting from the catalog into this device's settings. Take over the
// v2 value of this device's stored catalog before anything saves the catalog (a save would drop
// it), then store the migrated catalog without a new stamp: the migration is not a catalog change,
// so the sync has nothing to upload. A value already in the settings wins.
const legacyActiveSortingId = localStore.loadLegacyActiveSortingId();
if (legacyActiveSortingId !== null && storedCatalog) {
  try {
    if (state.settings.activeSortingId == null) updateSettings({ activeSortingId: legacyActiveSortingId });
    localStore.saveCatalog(state.catalog);
  } catch (err) {
    // Storage full or blocked: the v2 value stays in the stored catalog and is taken over on the
    // next start. The app still starts.
    console.warn('Could not take over the active sorting:', err);
  }
}

// Reads the URL fragment once at startup. An OAuth answer is removed from the address at once,
// before it is validated and before any request; only the answer to this device's pending trip
// (state, age, Bearer, drive.file) is adopted, and the token goes only to the adapter's token key.
// Never logs the URL or the token, only a validated error code. Updates settings.driveAutoReconnect.
function takeAuthReturn(settings) {
  const fragment = parseAuthFragment(location.hash);
  if (fragment) {
    try {
      history.replaceState(null, '', location.pathname + location.search);
    } catch (err) {
      console.warn('Could not remove the sign-in answer from the address:', err?.name);
    }
  }
  const marker = normalizeMarker(settings.driveAutoReconnect);
  const result = resolveAuthReturn({ fragment, pending: marker?.pending || null, now: Date.now(), scope: DRIVE_SCOPE });
  let next = marker;
  let tokenGeneration = 0;
  if (result.outcome === 'success') {
    tokenGeneration = driveAdapter.adoptToken(result.accessToken, result.expiresIn); // memory only until checked
    next = returned(marker);
  } else if (result.outcome === 'error') {
    console.info('Automatic Drive reconnect answered:', result.error);
    next = returned(marker, { error: result.error });
  } else if (marker?.pending) {
    next = unreturned(marker); // 'unreturned', or 'foreign' while a trip was pending
  }
  if (next !== marker) {
    autoTripSpent = true;
    settings.driveAutoReconnect = next;
    try {
      localStore.saveSettings(settings);
    } catch (err) {
      console.warn('Could not store the automatic reconnect state:', err);
    }
  }
  return { outcome: result.outcome, tokenGeneration };
}

// A new, empty catalog whose default sections are named in the app language (content the app
// creates is stored in the language of that moment).
function newEmptyCatalog() {
  return createEmptyCatalog([t('catalog.section.vinyl'), t('catalog.section.cds')]);
}

// Apply initial theme & view mode
document.documentElement.dataset.theme = state.settings.theme || 'dark';
// The static texts of index.html from the string catalog, before any module reads or wires them,
// and the conflict dialog's default reason (the other nodes the code renders follow below).
applyTranslations(document);
renderConflictTexts();
// The entered Client ID, else the optional preset (DEFAULT_GOOGLE_CLIENT_ID). The preset is used
// here only and never copied into the settings.
driveAdapter.init(effectiveGoogleClientId(state.settings));

// --- Toast Notifications ---
// Modal dialogs sit in the browser's top layer, above every z-index, so toasts in <body> would be
// hidden behind an open dialog. The toast container therefore lives in the modal dialog opened
// last, and in <body> while none is open.
const openModals = [];

function isModal(dialog) {
  try {
    return dialog.matches(':modal');
  } catch {
    return true; // no :modal support; the app opens every dialog with showModal()
  }
}

function trackModals(records) {
  for (const { target } of records) {
    if (!(target instanceof HTMLDialogElement)) continue;
    const i = openModals.indexOf(target);
    if (i !== -1) openModals.splice(i, 1);
    if (target.open && isModal(target)) openModals.push(target);
  }
}

function placeToastContainer() {
  const container = document.getElementById('toast-container');
  const host = openModals[openModals.length - 1] || document.body;
  if (container && container.parentElement !== host) host.appendChild(container);
}

const modalObserver = new MutationObserver((records) => {
  trackModals(records);
  placeToastContainer();
});
modalObserver.observe(document.body, { subtree: true, attributes: true, attributeFilter: ['open'] });

// Warnings ask for an action, so they stay twice as long.
const TOAST_MS = 4200;
const WARNING_TOAST_MS = 8400;

function notify(message, type = 'info') {
  // A dialog opened or closed in this task is not reported to the observer yet.
  trackModals(modalObserver.takeRecords());
  placeToastContainer();
  const container = document.getElementById('toast-container');
  const el = document.createElement('div');
  el.className = `toast toast-${type}`;
  el.textContent = message;
  container.appendChild(el);
  setTimeout(() => el.remove(), type === 'warning' ? WARNING_TOAST_MS : TOAST_MS);
}

// --- Sync Status Indicator ---
// labelKey: the badge label's string catalog key.
function setSyncIndicator(status, labelKey) {
  // A success state ("Synchronisiert", "Drive aktiv") needs a valid token: a request that started
  // before the token expired can still succeed afterwards. The sync's toast stays; the badge shows
  // the token state ("Neu verbinden") instead.
  if (status === 'ok' && !driveAdapter.isConnected()) [status, labelKey] = idleSyncState();
  state.syncStatus = status;
  state.syncLabelKey = labelKey;
  const pill = document.getElementById('btn-sync-status');
  const lbl = document.getElementById('sync-status-label');
  pill.className = `sync-pill sync-${status}`;
  lbl.textContent = t(labelKey);
  // The empty state's Drive button and hint show only while Drive is not connected (CSS on
  // html.drive-connected). Every token change made by the app (restored at startup, sign-in,
  // "Trennen", account switch, 401) passes through here; armTokenExpiryTimer() covers a token
  // that simply runs out.
  const connected = driveAdapter.isConnected();
  document.documentElement.classList.toggle('drive-connected', connected);
  if (connected && document.activeElement?.classList.contains('js-empty-drive')) {
    document.querySelector('#empty-add-btn')?.focus(); // the focused Drive button was hidden
  }
  armTokenExpiryTimer();
}

// One timer for the current token's expiry, re-armed on every badge change (so on every new
// token) and cleared without a token. When it fires, the badge shows "Neu verbinden" and the
// empty state its Drive button again, without a sign-in (that needs a tap). A running sync is
// left to report its own end state (a success state then shows the token state, see
// setSyncIndicator()); the check repeats until it is done.
let tokenExpiryTimer = null;
const TOKEN_EXPIRY_RECHECK_MS = 1000;

function armTokenExpiryTimer() {
  clearTimeout(tokenExpiryTimer);
  tokenExpiryTimer = null;
  const expiresAt = driveAdapter.tokenExpiresAtMs();
  if (!expiresAt) return;
  // + 50 ms: fire after isConnected() turned false; capped below the setTimeout maximum.
  const delay = Math.min(Math.max(0, expiresAt - Date.now()) + 50, 2 ** 31 - 1);
  tokenExpiryTimer = setTimeout(onTokenExpiryTimer, delay);
}

function onTokenExpiryTimer() {
  tokenExpiryTimer = null;
  if (driveAdapter.isConnected()) {
    armTokenExpiryTimer(); // fired early (clock change)
  } else if (state.syncStatus === 'busy') {
    tokenExpiryTimer = setTimeout(onTokenExpiryTimer, TOKEN_EXPIRY_RECHECK_MS);
  } else {
    refreshSyncBadge();
  }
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

// The sync epoch (Rule 1). Incremented by "Trennen", an account switch and "Lokalen Katalog
// leeren". A sync, push, conflict choice or shown conflict from an older epoch abandons itself
// and writes nothing: no catalog, settings, baseline or success badge.
let syncEpoch = 0;

// The only way to change the epoch. Running Drive requests of the old epoch are aborted so the
// sync lock frees at once; abortWrites: false (the clear) lets an upload already in flight finish.
// Pending upload stamps belong to the old link and baseline, so they are forgotten.
function bumpSyncEpoch({ abortWrites }) {
  syncEpoch++;
  driveAdapter.abortInFlight({ includeWrites: abortWrites });
  setPendingPushStamps([]);
}

// Pending upload stamps (settings.pendingPushStamps): one entry per upload attempt whose answer
// has not arrived, holding the snapshot's updatedAt. A sync that finds one of them on Drive adopts it as the
// baseline instead of asking or pulling (see decideSyncAction()). A failed write (storage full
// or blocked) keeps the list in memory and is only logged: it never stops an upload.
function setPendingPushStamps(list) {
  const current = state.settings.pendingPushStamps;
  if (Array.isArray(current) && current.length === list.length && current.every((s, i) => s === list[i])) return;
  state.settings = { ...state.settings, pendingPushStamps: list };
  try {
    localStore.saveSettings(state.settings);
  } catch (err) {
    console.warn('Could not store the pending uploads:', err);
  }
}

// Dialogs that hold catalog drafts. Settings and the conflict dialog hold none.
const EDITOR_DIALOG_IDS = ['media-modal', 'shelf-modal', 'sort-modal', 'ai-sort-modal'];

function isEditorOpen() {
  return EDITOR_DIALOG_IDS.some((id) => document.getElementById(id)?.open);
}

function isAnyDialogOpen() {
  return Boolean(document.querySelector('dialog[open]'));
}

// Drive is linked on this device, but the token is gone (expired, missing after a relaunch, or
// rejected with 401). A catalog file ID or a stored account hint counts as a link: the hint is
// saved right after sign-in, even when the first sync then fails. "Trennen" clears both.
function needsDriveReconnect() {
  return Boolean(
    effectiveGoogleClientId(state.settings) &&
    (state.settings.driveFileId || state.settings.driveAccountHint) &&
    !driveAdapter.isConnected()
  );
}

// The idle badge state (connected / reconnect / disconnected / local) as [status, labelKey].
function idleSyncState() {
  if (driveAdapter.isConnected()) return ['ok', 'sync.driveActive'];
  if (needsDriveReconnect()) return ['warn', 'sync.reconnect'];
  if (effectiveGoogleClientId(state.settings)) return ['local', 'sync.driveDisconnected'];
  return ['local', 'sync.local'];
}

// The only writer of the idle badge state. Busy, conflict and error states are set by the sync
// code itself.
function refreshSyncBadge() {
  setSyncIndicator(...idleSyncState());
}

// --- Cover Resolver (Official URL -> Local Cache -> Google Drive Private Cover) ---
// Own photos are validated on read (issue #9): a cached copy (object URL, Cache API entry with
// X-Cover-Version) is current while its version equals the item's coverUpdatedAt, or when it is
// this device's own pending photo (isOwnPendingCopy). An outdated copy stays visible (Q36) while
// the current photo downloads; the download replaces the cache entry and the shown images. A
// cache read replaces a shown copy only with a usable one, never while the editor saves a photo. A
// failed download is retried by the next sync that reaches Drive, not by renders. Reads never
// delete cache entries: only the prune after a pull and the editor do.
function forgetCoverUrl(itemId) {
  const shown = coverObjectUrls.get(itemId);
  if (!shown) return;
  URL.revokeObjectURL(shown.url);
  coverObjectUrls.delete(itemId);
}

// Registers a photo as the item's object URL. Images showing the replaced URL switch to the new one
// before it is revoked, so nothing disappears or flickers.
function setCoverUrl(itemId, blob, version) {
  const previous = coverObjectUrls.get(itemId);
  const url = URL.createObjectURL(blob);
  coverObjectUrls.set(itemId, { url, version });
  if (previous) {
    document.querySelectorAll('img').forEach((img) => {
      if (img.getAttribute('src') === previous.url) img.setAttribute('src', url);
    });
    URL.revokeObjectURL(previous.url);
  }
  return url;
}

function currentItem(itemId) {
  return state.catalog.items.find((i) => i.id === itemId) || null;
}

function isCopyUsable(item, copy) {
  return Boolean(copy) && (isCoverCurrent(item, copy.version) || isOwnPendingCopy(item, copy.version));
}

// A cached photo nobody needs: the item is gone or has no own photo, and the editor is not
// saving one for it right now.
function isCoverCopyUnused(itemId) {
  if (coverWritesInFlight.has(itemId)) return false;
  const item = currentItem(itemId);
  return !item || !hasOwnCover(item);
}

async function resolveCoverUrl(item) {
  if (item.coverUrl) return item.coverUrl;
  if (!hasOwnCover(item)) {
    // Removed here or on another device; the prune after a pull deletes the cache entry.
    forgetCoverUrl(item.id);
    return null;
  }
  if (!isCopyUsable(item, coverObjectUrls.get(item.id))) await readCachedCover(item.id);
  // Read the map only now: a download may have replaced the copy meanwhile.
  const copy = coverObjectUrls.get(item.id);
  if (isCopyUsable(item, copy)) return copy.url;
  // Outdated copy or none: fetch the current photo; an old copy stays visible meanwhile (Q36).
  const download = needsCoverDownload(item, copy) ? downloadCurrentCover(item) : null;
  if (copy) return copy.url;
  return download ? await download : null;
}

function coverDownloadKey(item) {
  return `${item.id}|${item.coverDriveFileId}|${item.coverUpdatedAt ?? null}`;
}

// The item's current own photo is on Drive and can be fetched now, and the copy shown here (if
// any) is not usable. A version whose download failed in this session counts only with
// retryFailed (the sync's retry).
function needsCoverDownload(item, copy, { retryFailed = false } = {}) {
  return hasOwnCover(item) && Boolean(item.coverDriveFileId) && driveAdapter.isConnected() &&
    !isCopyUsable(item, copy) && (retryFailed || !coverDownloadFailures.has(coverDownloadKey(item)));
}

// Reads the item's Cache API copy into an object URL. Without a shown copy it is installed even
// when outdated (the Q36 fallback while the current photo downloads). A shown copy is replaced
// only by a usable cached one, and only when the shown one is not usable: an outdated disk copy
// (e.g. after a download whose cache write failed) never replaces a shown photo, and parallel
// reads of one photo register it once.
async function readCachedCover(itemId) {
  const cached = await localStore.getCoverBlob(itemId);
  if (!cached) return;
  // Checked when the read completes: a read that started before the editor saved a new photo
  // must not replace it (the catalog still has the old version until the save ends).
  if (coverWritesInFlight.has(itemId)) return;
  const shown = coverObjectUrls.get(itemId);
  if (shown) {
    const item = currentItem(itemId);
    if (!item || shown.version === cached.version || isCopyUsable(item, shown) || !isCopyUsable(item, cached)) return;
  }
  setCoverUrl(itemId, cached.blob, cached.version);
}

// Downloads the item's current photo (one download per photo version). It is cached and shown
// only while the catalog still has that photo and the editor is not saving another; otherwise
// it is dropped. Without a usable Cache API it is shown from memory only. Returns the object URL
// or null.
// A download belongs to the sync epoch it started in: after "Trennen", an account switch or
// "Leeren" it caches and shows nothing, and a new epoch does not reuse it (Rule 1).
function downloadCurrentCover(item) {
  const version = item.coverUpdatedAt ?? null;
  const key = coverDownloadKey(item);
  const epoch = syncEpoch;
  const running = coverDownloads.get(item.id);
  if (running && running.key === key && running.epoch === epoch) return running.promise;
  const stillWanted = () => {
    const now = currentItem(item.id);
    // Same Drive file: a removal clears it and an upload to a new file changes it.
    return epoch === syncEpoch && Boolean(now) && !coverWritesInFlight.has(item.id) &&
      now.coverDriveFileId === item.coverDriveFileId && isCoverCurrent(now, version);
  };
  const entry = { key, epoch };
  entry.promise = (async () => {
    try {
      const blob = await driveAdapter.downloadCover(item.coverDriveFileId);
      // Drive may answer 200 with something that is not an image: never cache or show it.
      if (!(await isDisplayableImage(blob))) throw new Error(t('drive.error.coverNotImage'));
      if (epoch !== syncEpoch) {
        coverDownloadFailures.add(key); // the new epoch's next sync fetches it again
        return null;
      }
      coverDownloadFailures.delete(key);
      const result = await localStore.saveCoverBlob(item.id, blob, version, { guard: stillWanted });
      // 'refused': no longer wanted. 'unavailable' (no or failing Cache API): shown from memory only.
      if (result === 'refused' || !stillWanted()) return null;
      const hadCopy = coverObjectUrls.has(item.id);
      const url = setCoverUrl(item.id, blob, version);
      if (!hadCopy) fillEmptyCoverSlots(item, url); // a retry for a card that shows no photo yet
      mediaModal.showArrivedCover(item.id, url); // and for an open editor of that item
      return url;
    } catch (err) {
      coverDownloadFailures.add(key);
      if (epoch !== syncEpoch) return null; // abandoned with its epoch: no badge, no log
      if (err.message === 'AUTH_EXPIRED') {
        refreshSyncBadge();
      } else if (err?.code !== 'ABORTED') {
        console.warn(`Could not download the cover of ${item.id} from Drive:`, err);
      }
      return null; // an old copy stays visible (Q36)
    } finally {
      if (coverDownloads.get(item.id) === entry) coverDownloads.delete(item.id);
    }
  })();
  coverDownloads.set(item.id, entry);
  return entry.promise;
}

// Decodes the blob (createImageBitmap, else an <img>): empty or undecodable answers are rejected.
async function isDisplayableImage(blob) {
  if (!(blob instanceof Blob) || blob.size === 0) return false;
  if (typeof createImageBitmap === 'function') {
    try {
      const bitmap = await createImageBitmap(blob);
      bitmap.close?.();
      return true;
    } catch {
      return false;
    }
  }
  return new Promise((resolve) => {
    const url = URL.createObjectURL(blob);
    const img = new Image();
    img.onload = () => { URL.revokeObjectURL(url); resolve(true); };
    img.onerror = () => { URL.revokeObjectURL(url); resolve(false); };
    img.src = url;
  });
}

// Once per sync that reached Drive, after its decision and apply: fetches the current photo of
// items shown in an outdated version and retries this session's failed downloads (e.g. after
// reconnecting or coming back online).
function refreshOutdatedCovers() {
  for (const item of state.catalog.items) {
    const copy = coverObjectUrls.get(item.id);
    const tried = copy || coverDownloadFailures.has(coverDownloadKey(item));
    if (tried && needsCoverDownload(item, copy, { retryFailed: true })) downloadCurrentCover(item);
  }
}

// After an applied pull: deletes the cached photos of items that are gone or have no own photo
// any more (removed or replaced by an official cover, by any client). Each delete checks the
// current catalog right before it runs; photos still pending in it stay. Best effort.
async function pruneCoverCache(epoch) {
  const ids = await localStore.listCoverIds();
  for (const id of ids) {
    if (epoch !== syncEpoch) return;
    const deleted = await localStore.deleteCoverBlob(id, {
      guard: () => epoch === syncEpoch && isCoverCopyUnused(id)
    });
    if (deleted) forgetCoverUrl(id);
  }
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

// This device's view: settings.activeSortingId, or "Mein Regal" (the first sorting) when unset or
// when that sorting no longer exists.
function getActiveSorting() {
  return (
    state.catalog.sortings.find((s) => s.id === state.settings.activeSortingId) ||
    state.catalog.sortings[0]
  );
}

function renderAll() {
  const activeSorting = getActiveSorting();
  if (state.settings.activeSortingId && state.settings.activeSortingId !== activeSorting.id) {
    // The viewed sorting was deleted (here, on another device or by an import): keep the fallback,
    // so a later pull that brings the ID back does not switch the view.
    setActiveView(null);
  }
  const filtered = getFilteredItems();
  const isFiltered =
    Boolean(state.filters.search.trim()) ||
    state.filters.format !== 'all' ||
    state.filters.genre !== 'all';

  renderSortingsBar({
    catalog: state.catalog,
    activeSortingId: activeSorting.id,
    // A view change on this device, not a catalog change: no new stamp, no sync.
    onSelectSorting: (sortId) => {
      setActiveView(sortId);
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
    onConnectDrive: connectDriveFromEmptyState,
    onOpenSettings: () => settingsModal.open(),
    onOpenShelfEditor: () => shelfEditor.open()
  });

  // Update view toggle active buttons
  document.getElementById('btn-view-grid').classList.toggle('active', state.settings.viewMode !== 'list');
  document.getElementById('btn-view-list').classList.toggle('active', state.settings.viewMode === 'list');
}

// --- Persistence & Google Drive Sync ---
// Every save of the live catalog (or of a staged copy that becomes it) goes through here.
function storeCatalog(catalog) {
  try {
    localStore.saveCatalog(catalog);
  } catch (err) {
    catalogSaveFailed = true;
    throw err;
  }
  catalogSaveFailed = false;
}

function persistCatalog({ triggerSync = true } = {}) {
  state.catalog.updatedAt = new Date().toISOString();
  state.catalog.revision = (state.catalog.revision || 0) + 1;
  storeCatalog(state.catalog);

  if (!driveAdapter.isConnected()) {
    // The edit is saved locally; if the token is gone, the badge shows that it is not reaching Drive.
    refreshSyncBadge();
    return;
  }
  if (triggerSync && state.settings.autoSync) {
    clearTimeout(syncDebounceTimer);
    setSyncIndicator('busy', 'sync.syncing');
    // A full sync, not a bare push: it applies the same guards (conflict, emptied catalog).
    syncDebounceTimer = setTimeout(() => {
      syncWithDrive({ interactive: false });
    }, 1400);
  }
}

// Sets this device's view (settings.activeSortingId). A failed write (storage full or blocked)
// keeps the view in memory and is only logged: it must never stop a render, a catalog save or a
// sync.
function setActiveView(id) {
  saveDeviceSetting({ activeSortingId: id }, 'the view');
}

// Stores a per-device setting (view, language, reconnect marker). A failed write (storage full or
// blocked) keeps the value in memory for this session and is only logged. Returns whether it was stored.
function saveDeviceSetting(patch, what) {
  state.settings = { ...state.settings, ...patch };
  try {
    localStore.saveSettings(state.settings);
    return true;
  } catch (err) {
    console.warn(`Could not store ${what}:`, err);
    return false;
  }
}

function updateSettings(patch) {
  state.settings = { ...state.settings, ...patch };
  localStore.saveSettings(state.settings);
  driveAdapter.init(effectiveGoogleClientId(state.settings));
}

// Offline, DNS or blocked requests: fetch() rejects with a TypeError ("Failed to fetch",
// "NetworkError when attempting to fetch resource.", "Load failed"). A Drive request that missed
// its deadline (code TIMEOUT) counts as one too.
function isNetworkError(err) {
  if (err?.code === 'TIMEOUT') return true;
  return err instanceof TypeError && /fetch|network|load failed/i.test(err.message || '');
}

// Shared by push and pull. Conflicts are handled by the caller before this.
// silent: automatic run; no toast for an expired session or a missing connection.
function handleDriveError(err, { silent = false } = {}) {
  // Aborted on purpose ("Trennen", account switch, clear): no toast, no error badge. Defensive
  // only: every abort comes with an epoch change, and callers drop old-epoch errors first.
  if (err?.code === 'ABORTED') {
    refreshSyncBadge();
    return;
  }
  if (err?.message === 'AUTH_EXPIRED') {
    refreshSyncBadge();
    if (!silent) notify(t('sync.toast.sessionExpired'), 'error');
    return;
  }
  if (isNetworkError(err)) {
    setSyncIndicator('warn', 'sync.offline');
    if (!silent) notify(t('sync.toast.offline'), 'error');
    return;
  }
  setSyncIndicator('warn', 'sync.error');
  notify(err?.message || String(err), 'error');
}

// A missing connection or a missed deadline ends the sync pass (the remaining photos go with
// the next sync), as does an abort; other errors skip the photo. Photos uploaded so far are kept,
// unless the epoch changed (Rule 1: old-epoch work writes nothing).
async function uploadMissingLocalCovers(epoch = syncEpoch) {
  if (!driveAdapter.isConnected()) return;
  const uploaded = []; // { itemId, version, driveId }, applied once at the end
  try {
    for (const item of state.catalog.items) {
      if (epoch !== syncEpoch) return;
      if (!isCoverPending(item)) continue;
      const version = item.coverUpdatedAt ?? null;
      const cached = await localStore.getCoverBlob(item.id);
      // Only this device's own photo: an older copy of another device's pending photo would
      // overwrite its newer one on Drive. A photo the cache could not store comes from memory.
      let blob = cached && isOwnPendingCopy(item, cached.version) ? cached.blob : null;
      const inMemory = sessionOnlyCovers.get(item.id);
      if (!blob && inMemory && inMemory.version === version) blob = inMemory.blob;
      if (!blob || epoch !== syncEpoch) continue;
      try {
        const driveId = await driveAdapter.uploadCover(item.id, blob, { cached: state.settings });
        uploaded.push({ itemId: item.id, version, driveId });
      } catch (err) {
        if (isNetworkError(err) || err?.code === 'ABORTED') throw err;
        console.warn('Could not upload an own photo to Drive:', err);
      }
    }
  } finally {
    applyUploadedCovers(uploaded, epoch);
  }
}

// The single place where Drive IDs of uploaded photos reach the catalog: at the end of an upload
// pass, synchronously, only in its epoch (after "Trennen", an account switch or "Leeren" nothing
// is applied; the file is found by name later), and only to the current item with that ID that is
// still pending with the uploaded photo's version. The IDs are stored on this device first and
// published (and the session-only copies dropped) only after that save worked; if it fails,
// everything stays pending, the push fails and the next push uploads the photos again.
function applyUploadedCovers(uploaded, epoch) {
  if (epoch !== syncEpoch) return;
  const ids = new Map();
  for (const { itemId, version, driveId } of uploaded) {
    const item = currentItem(itemId);
    if (item && isCoverPending(item) && (item.coverUpdatedAt ?? null) === version) ids.set(itemId, driveId);
  }
  if (ids.size === 0) return;
  const staged = {
    ...state.catalog,
    items: state.catalog.items.map((i) => (ids.has(i.id) ? { ...i, coverDriveFileId: ids.get(i.id) } : i))
  };
  try {
    storeCatalog(staged);
  } catch (err) {
    const failure = new Error(t('sync.error.catalogNotSaved'));
    failure.cause = err;
    throw failure;
  }
  for (const item of state.catalog.items) {
    if (!ids.has(item.id)) continue;
    item.coverDriveFileId = ids.get(item.id);
    sessionOnlyCovers.delete(item.id);
  }
}

// Keeps only session-only photos whose item is still pending with that very version.
function dropStaleSessionOnlyCovers() {
  for (const [itemId, entry] of sessionOnlyCovers) {
    const item = currentItem(itemId);
    if (!item || !isCoverPending(item) || (item.coverUpdatedAt ?? null) !== entry.version) {
      sessionOnlyCovers.delete(itemId);
    }
  }
}

// The sync baseline: Drive modifiedTime and local catalog.updatedAt after a successful sync.
// Both sides agree from here on (or, when cleared, nothing is decided yet), so a conflict still
// shown is outdated and is closed.
// extra: settings from the same result (Drive IDs, the pending stamp list without the settled
// entry), stored in the same write as the baseline. Separate writes could store one without the
// other: a removed entry with the old baseline lets the next sync settle a second entry for the
// same version, and the timed-out attempt it stood for is then pulled when it lands.
function recordBaseline(remoteModifiedTime, localUpdatedAt, extra = {}) {
  updateSettings({ ...extra, lastRemoteModifiedTime: remoteModifiedTime, lastSyncedLocalUpdatedAt: localUpdatedAt });
  pendingConflict = null;
  const dialog = document.getElementById('conflict-modal');
  if (dialog.open) dialog.close();
}

// Uploads the local catalog and records the baseline on success. Never forced: pushCatalog()
// compares the remote modifiedTime with expectedRemoteModifiedTime (the remote state the caller
// decided on). Reports errors itself (an expired token surfaces as AUTH_EXPIRED before any
// request); the success badge and toast come from reportPushed(). A Drive change found right
// before the upload requests a fresh sync instead of using the error's payload.
// decisionStamp: the local updatedAt the caller decided on; a newer one returns 'retry'.
// Returns 'ok' (uploaded), 'retry' (catalog changed since the decision, nothing uploaded) or
// null (conflict, error, or a new epoch).
async function pushToDrive({ silent = false, expectedRemoteModifiedTime, decisionStamp } = {}) {
  const epoch = syncEpoch;
  let attemptStamp = null; // the entry this attempt added to pendingPushStamps
  setSyncIndicator('busy', 'sync.syncing');
  try {
    await uploadMissingLocalCovers(epoch);
    // After "Trennen", an account switch or a clear the token, settings and catalog belong to
    // another epoch: this push must not write the catalog there.
    if (epoch !== syncEpoch) return null;
    // Snapshot: an edit made during the upload keeps the catalog dirty for the next sync.
    const snapshot = JSON.parse(JSON.stringify(state.catalog));
    if (decisionStamp !== undefined && snapshot.updatedAt !== decisionStamp) return 'retry';
    // One entry per attempt, remembered before the upload starts: if its answer is lost
    // (deadline), a later sync that finds this snapshot on Drive knows it is this device's own.
    // A retry of the same snapshot adds another entry. Kept on failure (except a refused upload,
    // below); an entry for an upload that never left is harmless.
    setPendingPushStamps(addPendingStamp(state.settings.pendingPushStamps, snapshot.updatedAt));
    attemptStamp = snapshot.updatedAt;
    const cached = { ...state.settings, lastRemoteModifiedTime: expectedRemoteModifiedTime };
    const res = await driveAdapter.pushCatalog(snapshot, { cached });
    if (epoch !== syncEpoch) return null;
    // Only this attempt is confirmed: one entry goes. An older timed-out upload, or an earlier
    // attempt of this same snapshot, may still land later. One write with the baseline.
    recordBaseline(res.modifiedTime, snapshot.updatedAt, {
      driveFileId: res.fileId,
      driveFolderId: res.folderId,
      driveCoversFolderId: res.coversFolderId,
      pendingPushStamps: dropPendingStamp(state.settings.pendingPushStamps, snapshot.updatedAt)
    });
    return 'ok';
  } catch (err) {
    if (epoch !== syncEpoch) return null;
    if (err instanceof SyncConflictError) {
      // Refused before the upload request (Drive changed): nothing was sent, so this attempt's
      // entry goes. Every other failure keeps it, because that upload may have reached Drive.
      if (attemptStamp !== null) {
        setPendingPushStamps(dropPendingStamp(state.settings.pendingPushStamps, attemptStamp));
      }
      deferSync({ interactive: !silent, conflict: true });
    } else {
      handleDriveError(err, { silent });
    }
    return null;
  }
}

// Rule 2: the only place where a Drive version replaces the local catalog, for every caller
// (automatic sync, manual sync, conflict choice). It applies only in the decision's epoch,
// while the local catalog is unchanged since the decision and no editor dialog is open.
// Otherwise nothing is applied and a fresh sync is requested (conflict: a conflict choice was
// held back, so the badge keeps "Abgleich nötig"). Uses saveCatalog (not persistCatalog) so
// updatedAt stays equal to the remote one. Returns true when applied.
function commitPull(remote, basis, { interactive, conflict = false }) {
  if (basis.epoch !== syncEpoch) return false;
  if (state.catalog.updatedAt !== basis.localStamp || isEditorOpen()) {
    deferSync({ interactive, conflict });
    return false;
  }
  clearTimeout(syncDebounceTimer);
  state.catalog = remote.catalog;
  dropStaleSessionOnlyCovers();
  storeCatalog(state.catalog);
  recordBaseline(remote.modifiedTime, remote.catalog.updatedAt, {
    driveFileId: remote.fileId,
    driveFolderId: remote.folderId,
    driveCoversFolderId: remote.coversFolderId
  });
  renderAll();
  // Fire-and-forget: changed photos are found on read (resolveCoverUrl), removed ones here.
  pruneCoverCache(syncEpoch).catch((err) => console.warn('Could not prune the cover cache:', err));
  return true;
}

// Rule 2: requests one fresh sync. It runs right away (after the running sync) unless an editor
// dialog is open; then it runs when the last one closes.
function deferSync({ interactive = false, conflict = false } = {}) {
  pendingSync = { interactive: Boolean(pendingSync?.interactive || interactive) };
  if (conflict) {
    setSyncIndicator('warn', 'sync.conflict');
  } else {
    refreshSyncBadge();
  }
  flushPendingSync();
}

// An interactive pending sync keeps its toasts; an automatic one runs only if auto-sync is
// still on and the token valid. If it cannot run, the badge shows the actual state.
function flushPendingSync() {
  if (!pendingSync || isEditorOpen()) return;
  const { interactive } = pendingSync;
  pendingSync = null;
  if (interactive && driveAdapter.isConnected()) {
    syncWithDrive({ interactive: true });
  } else if (interactive || !maybeAutoSync()) {
    refreshSyncBadge();
  }
}

// Final success states of a sync or a conflict choice.
function reportPulled() {
  setSyncIndicator('ok', 'sync.synced');
  notify(t('sync.toast.pulled', { items: t('count.media', { count: state.catalog.items.length }) }), 'success');
}

function reportPushed({ created = false, toast = true } = {}) {
  setSyncIndicator('ok', 'sync.synced');
  if (created) {
    notify(t('sync.toast.created'), 'success');
  } else if (toast) {
    notify(t('sync.toast.pushed'), 'success');
  }
}

// Shows a decided conflict with the basis it was decided on. While an editor is open it waits
// for a fresh sync (Q11); Settings may stay open under it, and an open conflict dialog is
// updated in place.
function showConflict(remotePayload, reason, basis, { interactive }) {
  if (!remotePayload.catalog) {
    // Currently unreachable: needsRemoteCatalog() downloads the catalog for every conflict
    // decision (unit-tested). Nothing can be shown, and deciding again would decide the same,
    // so stop with an error badge instead of requesting a sync that could loop.
    setSyncIndicator('warn', 'sync.error');
    return;
  }
  if (isEditorOpen()) {
    deferSync({ interactive, conflict: true });
    return;
  }
  setSyncIndicator('warn', 'sync.conflict');
  openConflictModal(remotePayload, reason, basis);
}

// Runs one task at a time: syncs and the conflict dialog's choices.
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
    // An automatic run that waited for the lock: auto-sync may have been turned off meanwhile.
    if (!entry.interactive && !state.settings.autoSync) {
      if (state.syncStatus === 'busy') refreshSyncBadge();
      return;
    }
    // An adopted own upload is not an attempt: the pass after it must still push. Each adopt
    // removes one entry and records the Drive version as the baseline (so the same version never
    // counts again), and entries are only added by the push that ends the loop, so there are at
    // most MAX_PENDING_PUSH_STAMPS adopt passes.
    const pass = { epoch: syncEpoch, reachedDrive: false };
    let settled = false;
    for (let attempt = 0; attempt < MAX_SYNC_ATTEMPTS && !settled; ) {
      const outcome = await runSync({ interactive: entry.interactive, pass });
      if (outcome === 'adopted') continue;
      if (outcome === 'retry') attempt++;
      else settled = true;
    }
    // Edits keep arriving during the sync; the debounced sync of the latest one follows.
    if (!settled) refreshSyncBadge();
    // After the decision and apply, so a pulled version change is not fetched twice.
    if (pass.reachedDrive && pass.epoch === syncEpoch) refreshOutdatedCovers();
  });
  return entry.promise;
}

// One sync pass. Returns 'retry' when the decision no longer matches the state it was made on,
// 'adopted' when Drive held one of this device's own unconfirmed uploads (decide again).
// pass.reachedDrive: set once Drive answered (the sync then retries outdated photos).
async function runSync({ interactive, pass }) {
  if (!driveAdapter.isConnected()) {
    refreshSyncBadge();
    if (interactive) notify(t('sync.toast.notConnected'), 'error');
    return undefined;
  }
  const automatic = !interactive;
  const epoch = syncEpoch;
  const stale = () => epoch !== syncEpoch;
  setSyncIndicator('busy', 'sync.checking');
  try {
    const remote = await driveAdapter.getRemoteState(state.settings);
    if (stale()) return undefined;
    pass.reachedDrive = true;
    // IDs may be cached right away; the baseline only after a successful pull or push.
    updateSettings({
      driveFolderId: remote.folderId,
      driveCoversFolderId: remote.coversFolderId,
      driveFileId: remote.fileId
    });

    const { lastRemoteModifiedTime, lastSyncedLocalUpdatedAt } = state.settings;
    const localStamp = state.catalog.updatedAt;
    const basis = { epoch, localStamp, remoteModifiedTime: remote.modifiedTime };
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
      sameUpdatedAt: remoteCatalog ? remoteCatalog.updatedAt === localStamp : null,
      remoteIsOwnUpload: remoteCatalog
        ? isPendingStamp(state.settings.pendingPushStamps, remoteCatalog.updatedAt)
        : null
    });

    switch (action) {
      case 'adopt-own-upload':
        // Drive holds a snapshot this device uploaded without getting the answer, in a version
        // not accounted for yet (decideSyncAction() checks isUnaccountedRemote()). Record it as
        // the baseline and decide again: newer local work is then pushed without a dialog, and
        // the older snapshot is never pulled over it. One entry goes: another attempt may still
        // land later. Baseline and removal in one write.
        recordBaseline(remote.modifiedTime, remoteCatalog.updatedAt, {
          pendingPushStamps: dropPendingStamp(state.settings.pendingPushStamps, remoteCatalog.updatedAt)
        });
        return 'adopted';
      case 'adopt-baseline':
        // A local edit made during the download: decide again (no false "Synchronisiert").
        if (state.catalog.updatedAt !== localStamp) return 'retry';
        // Also the late attempt of a snapshot this device still holds: one entry goes, but only
        // for a Drive version not accounted for yet (never for the baseline's own version). In
        // the same write as the baseline.
        recordBaseline(
          remote.modifiedTime,
          localStamp,
          isUnaccountedRemote(input)
            ? { pendingPushStamps: dropPendingStamp(state.settings.pendingPushStamps, localStamp) }
            : {}
        );
      // falls through
      case 'noop':
        setSyncIndicator('ok', 'sync.synced');
        if (interactive) notify(t('sync.toast.upToDate'), 'success');
        return undefined;
      case 'pull':
        if (commitPull(remotePayload, basis, { interactive })) reportPulled();
        return undefined;
      case 'conflict':
        // The dialog shows the current catalog; its basis must be that catalog.
        if (state.catalog.updatedAt !== localStamp) return 'retry';
        showConflict(remotePayload, conflictReason({ ...input, remoteHasItems }), basis, { interactive });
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
  // The user signs in by hand in this session: no automatic trip may start next to it (a resume
  // resets `connecting` while the popup's answer may still be on its way).
  autoTripSpent = true;
  try {
    const switchingAccount = prompt === 'select_account';
    const previousHint = state.settings.driveAccountHint || '';
    const authorizedBy = clientKey(effectiveGoogleClientId(state.settings)); // the Client ID of this sign-in
    try {
      await driveAdapter.signIn({ prompt, loginHint: switchingAccount ? '' : previousHint });
    } catch (err) {
      refreshSyncBadge();
      notify(err.message, 'error');
      return;
    }
    if (!(await finishConnect({ previousHint, switchingAccount, authorizedBy }))) return;
    await syncWithDrive({ interactive: true });
  } finally {
    connecting = false;
  }
}

// After a sign-in by tap or by the automatic redirect: reads the account email, links this device
// to the account and arms the automatic reconnect, if the Client ID that authorized the sign-in
// (authorizedBy, its clientKey()) is still the effective one. Returns false when the token is not
// to be used: the epoch changed meanwhile ("Trennen" or a clear), a 401, or (redirect only) a known
// email other than the stored hint: that token is dropped and the trip stays off until a tap
// succeeds, never a silent account switch. A redirect token (tokenGeneration) is stored only once
// the check confirmed its account, and dropped when the check is abandoned; a newer sign-in wins.
async function finishConnect({
  previousHint, switchingAccount = false, viaRedirect = false, authorizedBy, tokenGeneration
}) {
  const epoch = syncEpoch;
  const email = await driveAdapter.getAccountEmail();
  if (viaRedirect && driveAdapter.tokenGeneration() !== tokenGeneration) return false; // a newer sign-in took over
  if (epoch !== syncEpoch) {
    if (viaRedirect && driveAdapter.forgetToken(tokenGeneration)) refreshSyncBadge();
    return false;
  }
  if (!driveAdapter.isConnected()) {
    // getAccountEmail() hit a 401
    handleDriveError(new Error('AUTH_EXPIRED'), { silent: viaRedirect });
    return false;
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
  if (viaRedirect && accountChanged) {
    driveAdapter.forgetToken(tokenGeneration);
    saveAutoReconnect(blocked(state.settings.driveAutoReconnect));
    refreshSyncBadge();
    return false;
  }
  // Stored only when the lookup confirmed the account; with an unknown email (the lookup failed, or
  // was cut off by a reload) the redirect token serves this session only, the link stays.
  if (viaRedirect && email) driveAdapter.keepToken(tokenGeneration);
  const patch = { driveAccountHint: email || (switchingAccount ? '' : previousHint) };
  const clientId = effectiveGoogleClientId(state.settings);
  if (clientKey(clientId) === authorizedBy) patch.driveAutoReconnect = armed(state.settings.driveAutoReconnect, clientId);
  if (accountChanged) {
    bumpSyncEpoch({ abortWrites: true });
    for (const field of DRIVE_LINK_FIELDS) patch[field] = null;
  }
  updateSettings(patch);
  return true;
}

// --- Automatic reconnect by redirect (CLAUDE.md invariant 6, js/core/drive-redirect.js) ---
let autoTripRunning = false; // the reachability probe is running
let leavingTimer = null; // set while the page is leaving for Google
let leavingSince = 0;
const TRIP_LEAVE_TIMEOUT_MS = 60 * 1000; // Q69
const TEXT_FIELDS = 'textarea, [contenteditable=""], [contenteditable="true"], input:not([type]), ' +
  'input[type="text"], input[type="search"], input[type="email"], input[type="url"], input[type="number"], ' +
  'input[type="password"], input[type="tel"]';

function saveAutoReconnect(marker) {
  return saveDeviceSetting({ driveAutoReconnect: marker }, 'the automatic reconnect state');
}

function autoTripBlocker() {
  const ownBadge = state.syncLabelKey === 'sync.connecting';
  return autoReconnectBlocker({
    marker: state.settings.driveAutoReconnect,
    clientId: effectiveGoogleClientId(state.settings),
    accountHint: state.settings.driveAccountHint,
    now: Date.now(),
    connected: driveAdapter.isConnected(),
    signingIn: connecting,
    gisLoaded: driveAdapter.isGisLoaded(),
    spent: autoTripSpent,
    online: navigator.onLine,
    visible: document.visibilityState === 'visible',
    dialogOpen: isAnyDialogOpen(),
    typing: Boolean(document.activeElement?.matches?.(TEXT_FIELDS)),
    // Anything the page load would lose or cut off: a running sync or Drive request, a cover
    // write, a photo that lives only in memory, a catalog that could not be stored, an import.
    busy: (state.syncStatus === 'busy' && !ownBadge) || driveAdapter.hasRequestsInFlight() ||
      Boolean(queuedSyncRun) || coverWritesInFlight.size > 0 || sessionOnlyCovers.size > 0 || catalogSaveFailed ||
      importsInFlight > 0
  });
}

// Whether Google's sign-in server answers at all (navigator.onLine is true on flaky networks).
async function probeAuthServer() {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), PROBE_TIMEOUT_MS);
  try {
    await fetch(PROBE_URL, {
      mode: 'no-cors', cache: 'no-store', credentials: 'omit', referrerPolicy: 'no-referrer', signal: controller.signal
    });
    return true;
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}

async function maybeAutoReconnect() {
  if (autoTripRunning || leavingTimer || autoTripBlocker()) return false;
  autoTripRunning = true;
  setSyncIndicator('busy', 'sync.connecting');
  const restoreBadge = () => {
    if (state.syncLabelKey === 'sync.connecting') refreshSyncBadge();
  };
  try {
    // A failed probe spends nothing: the next opening or return tries again.
    if (!(await probeAuthServer()) || autoTripBlocker()) {
      restoreBadge();
      return false;
    }
    const previous = state.settings.driveAutoReconnect;
    const tripState = newState(crypto.getRandomValues(new Uint8Array(16)));
    if (!saveAutoReconnect(started(previous, tripState, Date.now()))) {
      state.settings = { ...state.settings, driveAutoReconnect: previous }; // no trip without its stored state
      restoreBadge();
      return false;
    }
    autoTripSpent = true;
    leaveForTrip(buildAuthUrl({
      clientId: effectiveGoogleClientId(state.settings),
      redirectUri: redirectUriFor(location.href),
      scope: DRIVE_SCOPE,
      state: tripState,
      loginHint: state.settings.driveAccountHint
    }));
    return true;
  } finally {
    autoTripRunning = false;
  }
}

// The startup attempt. Google Identity Services loads as an async script and often arrives after
// the first render: when only that blocks the trip, it is tried once more as soon as the script has
// loaded (or failed); every other condition is checked again then.
function startupAutoReconnect() {
  const script = document.getElementById('gis-script');
  if (autoTripBlocker() !== 'no-gis' || !script) {
    maybeAutoReconnect();
    return;
  }
  let retried = false;
  const retry = () => {
    if (retried) return;
    retried = true;
    maybeAutoReconnect();
  };
  script.addEventListener('load', retry, { once: true });
  script.addEventListener('error', retry, { once: true });
}

// The page is inert while it leaves, so no draft can start that the page load would drop. If this
// document is still here TRIP_LEAVE_TIMEOUT_MS later (timer, or a return to the foreground after
// that), the trip is given up (Q69): the navigation is stopped, the page usable again and this
// opening skipped; the give-up counts towards the strike limit (abandoned()).
function leaveForTrip(url) {
  document.body.inert = true;
  leavingSince = Date.now();
  leavingTimer = setTimeout(abandonTrip, TRIP_LEAVE_TIMEOUT_MS);
  location.replace(url);
}

function abandonTrip() {
  if (!leavingTimer) return;
  clearTimeout(leavingTimer);
  leavingTimer = null;
  window.stop(); // a late answer must not replace the page after the trip was given up
  document.body.inert = false;
  const marker = normalizeMarker(state.settings.driveAutoReconnect);
  if (marker?.pending) saveAutoReconnect(abandoned(marker));
  if (state.syncLabelKey === 'sync.connecting') refreshSyncBadge();
  renderAll(); // window.stop() also aborted cover images that were still loading
}

// A trip came back with a token: the account check runs under the sync lock, so a sync started
// meanwhile (an edit) waits for it and finds no token if the check drops it. Then the usual
// automatic sync.
async function finishRedirectConnect() {
  const previousHint = state.settings.driveAccountHint || '';
  // The trip left only for the Client ID its marker was armed for.
  const authorizedBy = normalizeMarker(state.settings.driveAutoReconnect)?.clientKey || '';
  let linked = false;
  try {
    await withSyncLock(async () => {
      setSyncIndicator('busy', 'sync.checking');
      linked = await finishConnect({
        previousHint, viaRedirect: true, authorizedBy, tokenGeneration: authReturn.tokenGeneration
      });
    });
  } catch (err) {
    // The checked link could not be stored (storage full or blocked): it stays in memory for this
    // session, and the sync goes on while the token is valid.
    console.warn('Could not store the Drive link after the automatic reconnect:', err);
    linked = driveAdapter.isConnected();
    if (!linked) refreshSyncBadge();
  }
  if (linked && !maybeAutoSync()) refreshSyncBadge();
}

// "Mit Google Drive verbinden" in the empty state, decided at tap time. With a Client ID (entered
// or preset) connectDrive() runs synchronously from the tap, so the GIS popup opens before the
// first await; a known account (expired token) is passed as login_hint, as from the badge.
function connectDriveFromEmptyState() {
  // A sign-in is running: its own sync follows once the account hint and Drive IDs are settled.
  if (connecting) return;
  if (driveAdapter.isConnected()) {
    // The button is hidden while connected; this covers a stale one (token restored meanwhile).
    syncWithDrive({ interactive: true });
  } else if (effectiveGoogleClientId(state.settings)) {
    connectDrive({ prompt: '' });
  } else {
    settingsModal.open({ focusClientId: true });
    notify(t('sync.toast.needClientId'), 'info');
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
// Syncs at most once per minute, never while a dialog is open: then the sync is pending and runs
// when the dialog closes (lastAutoSyncAt is set when it starts). A shown conflict already asks.
function onAppResume() {
  // Safety reset: a GIS popup that never calls back must not block further taps for the session.
  connecting = false;
  const due = Date.now() - lastAutoSyncAt >= AUTO_SYNC_MIN_INTERVAL_MS;
  if (due && isAnyDialogOpen() && state.settings.autoSync && driveAdapter.isConnected()) {
    if (!document.getElementById('conflict-modal').open) {
      pendingSync = { interactive: Boolean(pendingSync?.interactive) };
    }
    return;
  }
  if (due && maybeAutoSync()) return;
  // Also replaces a stale warn state such as "Sync-Fehler"; a running operation sets its own.
  if (state.syncStatus !== 'busy' && !driveAdapter.isConnected()) {
    refreshSyncBadge();
  }
  maybeAutoReconnect(); // only without a token and when nothing else runs (autoTripBlocker())
}

// reason: 'remote-changed' | 'local-emptied' | 'no-baseline' (see conflictReason()).
// basis: the epoch, local updatedAt and Drive modifiedTime the conflict was decided on (Rule 3).
function openConflictModal(remotePayload, reason, basis) {
  pendingConflict = { remote: remotePayload, reason, basis };
  const dialog = document.getElementById('conflict-modal');
  renderConflictTexts();

  // The highlighted choice: the Drive version for an emptied local catalog, the upload after a
  // change on another device, none at the first connect (no-baseline: e.g. the demo collection
  // against an existing Drive catalog, where neither side is the expected one).
  const preferred = reason === 'local-emptied' ? 'remote' : reason === 'no-baseline' ? null : 'local';
  const btnRemote = document.getElementById('btn-conflict-remote');
  const btnLocal = document.getElementById('btn-conflict-local');
  btnRemote.classList.toggle('btn-primary', preferred === 'remote');
  btnRemote.classList.toggle('btn-secondary', preferred !== 'remote');
  btnLocal.classList.toggle('btn-primary', preferred === 'local');
  btnLocal.classList.toggle('btn-secondary', preferred !== 'local');

  if (dialog.open) return;
  // Without a highlighted choice, keyboard focus does not pick a side either: the heading takes it.
  // Otherwise the heading is not focusable, and the dialog focuses its first button as before.
  const title = document.getElementById('conflict-title');
  if (preferred === null) title.setAttribute('tabindex', '-1');
  else title.removeAttribute('tabindex');
  dialog.showModal();
  if (preferred === null) title.focus();
}

// The texts of the shown conflict: why it was decided, and both catalogs' counts and dates.
// Without one, the dialog's default reason (startup, language switch).
function renderConflictTexts() {
  const reasonEl = document.getElementById('conflict-reason');
  if (!pendingConflict) {
    reasonEl.innerHTML = tHtml('conflict.remoteChanged.html');
    return;
  }
  const { remote, reason } = pendingConflict;
  const remoteCount = remote.catalog.items.length;
  if (reason === 'local-emptied') {
    reasonEl.textContent = t('conflict.localEmptied', { count: remoteCount });
  } else if (reason === 'no-baseline') {
    reasonEl.textContent = t('conflict.noBaseline');
  } else {
    reasonEl.innerHTML = tHtml('conflict.remoteChanged.html');
  }
  const side = (labelKey, catalog) =>
    `<div><strong>${escapeHtml(t(labelKey))}</strong> ${escapeHtml(t('conflict.summary', {
      items: t('count.media', { count: catalog.items.length }),
      date: formatDateTime(catalog.updatedAt)
    }))}</div>`;
  document.getElementById('conflict-summary').innerHTML = `
    ${side('conflict.local', state.catalog)}
    ${side('conflict.remote', remote.catalog)}
  `;
}

// Rule 3: a choice runs under the sync lock, after any running sync, and only on the basis the
// dialog showed. After an epoch change it does nothing at all. If the catalog was edited
// meanwhile it does nothing but request a fresh sync, which asks again with current numbers;
// a changed Drive file is found by each action before it writes.
function runConflictChoice(action) {
  const conflict = pendingConflict;
  pendingConflict = null;
  document.getElementById('conflict-modal').close();
  if (!conflict) {
    refreshSyncBadge();
    return;
  }
  withSyncLock(async () => {
    const { basis } = conflict;
    if (basis.epoch !== syncEpoch) return;
    if (state.catalog.updatedAt !== basis.localStamp) {
      deferSync({ interactive: true, conflict: true });
      return;
    }
    await action(conflict);
  });
}

// Both choices record the baseline once their action succeeded. Closing the dialog without a
// choice (Escape, Back) records nothing, so the next sync finds the same conflict again.
// "Drive-Version übernehmen": only the Drive version the dialog showed, through the Rule-2 gate.
document.getElementById('btn-conflict-remote').addEventListener('click', () => {
  runConflictChoice(async ({ remote, basis }) => {
    setSyncIndicator('busy', 'sync.checking');
    let meta;
    try {
      meta = await driveAdapter.getFileMetadata(remote.fileId).catch((err) => {
        if (err?.status === 404) return null;
        throw err;
      });
    } catch (err) {
      if (basis.epoch === syncEpoch) handleDriveError(err);
      return;
    }
    if (basis.epoch !== syncEpoch) return;
    if (!meta || meta.trashed || meta.modifiedTime !== basis.remoteModifiedTime) {
      deferSync({ interactive: true, conflict: true });
      return;
    }
    if (commitPull(remote, basis, { interactive: true, conflict: true })) {
      setSyncIndicator('ok', 'sync.synced');
      notify(t('sync.toast.remoteTaken'), 'success');
      // Drive's photos whose earlier download failed (renders do not retry them).
      refreshOutdatedCovers();
    }
  });
});

// "Lokale Version hochladen": uploads only over the Drive version the dialog showed and only the
// catalog the dialog showed (Q20); otherwise a fresh sync asks again.
document.getElementById('btn-conflict-local').addEventListener('click', () => {
  runConflictChoice(async ({ basis }) => {
    const outcome = await pushToDrive({
      silent: false,
      expectedRemoteModifiedTime: basis.remoteModifiedTime,
      decisionStamp: basis.localStamp
    });
    if (outcome === 'retry') deferSync({ interactive: true, conflict: true });
    if (outcome === 'ok') reportPushed();
  });
});

function loadDemoData() {
  if (state.catalog.items.length > 0 && !confirm(t('demo.confirmReplace'))) {
    return;
  }
  state.catalog = createDemoCatalog(t);
  dropStaleSessionOnlyCovers();
  setActiveView(null); // like "Lokalen Katalog leeren": start with "Mein Regal"
  persistCatalog({ triggerSync: true });
  renderAll();
  notify(t('demo.loaded'), 'success');
}

// --- Initialize Modals ---
const mediaModal = setupMediaModal({
  getState: () => ({ catalog: state.catalog, settings: state.settings }),
  resolveCoverUrl,
  notify,
  // coverIntent: 'keep' | 'photo' (pendingPhotoBlob) | 'remove' | 'official' (what the edit did to
  // the cover). The editor sends intent, not IDs.
  onSaveItem: async ({ item, isNew, targetShelfSectionId, pendingPhotoBlob, coverIntent = 'keep' }) => {
    const before = isNew ? null : currentItem(item.id);
    // The cover fields the editor does not send come from the catalog item as it is now: a sync
    // may have uploaded the photo and set its Drive ID while the editor was open.
    if (before) {
      item.coverUpdatedAt = before.coverUpdatedAt ?? null; // a photo change below stamps a new one
      if (coverIntent === 'keep') {
        item.coverUrl = before.coverUrl;
        item.coverDriveFileId = before.coverDriveFileId;
        item.hasLocalCover = before.hasLocalCover;
      }
    }
    const previousDriveCoverId = before?.coverDriveFileId || null;
    // Only a real change of the own photo gets a new version: a new photo, or an own photo
    // removed or replaced by an official cover.
    const photoRemoved = (coverIntent === 'remove' || coverIntent === 'official') && Boolean(before) && hasOwnCover(before);
    const coverChanged = Boolean(pendingPhotoBlob) || photoRemoved;
    // Downloads and the prune leave this item's cache entry alone until the catalog holds the new state.
    if (coverChanged) coverWritesInFlight.add(item.id);
    let photoCache = null; // saveCoverBlob() result for a new photo
    try {
      // Handle local photo storage. A new cover version tells other devices to drop their copy.
      if (pendingPhotoBlob) {
        item.coverUpdatedAt = new Date().toISOString();
        photoCache = await localStore.saveCoverBlob(item.id, pendingPhotoBlob, item.coverUpdatedAt);
        // Shown at once; without a usable Cache API this in-memory copy is the only one here.
        setCoverUrl(item.id, pendingPhotoBlob, item.coverUpdatedAt);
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
            console.warn('Cover upload to Drive deferred:', err);
          }
        }
        // Neither cached nor on Drive: the next sync of this session uploads it from memory.
        if (photoCache !== 'saved' && !item.coverDriveFileId) {
          sessionOnlyCovers.set(item.id, { blob: pendingPhotoBlob, version: item.coverUpdatedAt });
        } else {
          sessionOnlyCovers.delete(item.id);
        }
      } else if (photoRemoved) {
        // Also when an official cover replaces the own photo.
        sessionOnlyCovers.delete(item.id);
        item.coverUpdatedAt = new Date().toISOString();
        await localStore.deleteCoverBlob(item.id);
        forgetCoverUrl(item.id);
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
    } finally {
      if (coverChanged) coverWritesInFlight.delete(item.id);
    }
    renderAll();
    notify(t(isNew ? 'media.added' : 'media.saved'), 'success');
    // Q38: neither stored on this device nor on Drive, the photo is gone after a reload.
    if (photoCache === 'unavailable' && !item.coverDriveFileId) {
      notify(t('media.sessionOnlyPhoto'), 'warning');
    }
  },
  onDeleteItem: async (id) => {
    const existing = state.catalog.items.find((i) => i.id === id);
    sessionOnlyCovers.delete(id);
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
    notify(t('media.deleted'));
    forgetCoverUrl(id);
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
    if (activate) setActiveView(sorting.id);
    persistCatalog({ triggerSync: true });
    renderAll();
  },
  onDeleteSorting: (id) => {
    if (!state.catalog.sortings.some((s) => s.id === id && !s.builtin)) return;
    state.catalog.sortings = state.catalog.sortings.filter((s) => s.id !== id || s.builtin);
    persistCatalog({ triggerSync: true });
    renderAll(); // also clears this device's view setting if it was the deleted sorting
  },
  onSelectSorting: (id) => {
    setActiveView(id);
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
    driveNeedsReconnect: needsDriveReconnect(),
    clientIdSource: googleClientIdSource(state.settings)
  }),
  notify,
  onUpdateSettings: (patch) => {
    const previousClientId = effectiveGoogleClientId(state.settings);
    updateSettings(patch);
    if (effectiveGoogleClientId(state.settings) !== previousClientId) refreshSyncBadge();
  },
  onConnectDrive: ({ connected = false } = {}) => connectDrive({ prompt: connected ? 'select_account' : '' }),
  onSyncNow: async () => {
    await syncWithDrive({ interactive: true });
  },
  onDisconnectDrive: () => {
    bumpSyncEpoch({ abortWrites: true });
    driveAdapter.signOut();
    // Unlink the device: the same account finds /Plattenregal/catalog.json by name on the next
    // connect; another account must not inherit these IDs.
    const unlink = { driveAccountHint: '', driveAutoReconnect: null };
    for (const field of DRIVE_LINK_FIELDS) unlink[field] = null;
    updateSettings(unlink);
    refreshSyncBadge();
    notify(t('sync.toast.disconnected'));
  },
  onExportJson: () => exportCatalogJson(state.catalog),
  onExportMarkdown: () => {
    const active = getActiveSorting();
    const groups = applySorting(state.catalog, active, getFilteredItems());
    exportActiveViewMarkdown(state.catalog, groups, sortingName(active));
  },
  onImportJsonFile: async (file) => {
    importsInFlight++;
    try {
      const imported = await readImportedJsonFile(file);
      if (!confirm(t('import.confirm', { count: imported.items.length }))) return;
      state.catalog = imported;
      dropStaleSessionOnlyCovers(); // kept only for an item still pending with that photo
      persistCatalog({ triggerSync: true });
      renderAll();
      notify(t('import.done', { count: imported.items.length }), 'success');
    } catch (err) {
      notify(t('import.failed', { message: err.message }), 'error');
    } finally {
      importsInFlight--;
    }
  },
  onToggleTheme: () => {
    const next = state.settings.theme === 'dark' ? 'light' : 'dark';
    document.documentElement.dataset.theme = next;
    updateSettings({ theme: next });
  },
  onSetLanguage: (lang) => switchLanguage(lang),
  onLoadDemo: loadDemoData,
  // Rule 1: resets this device at once, as an epoch change: every sync, choice and conflict of the
  // old epoch abandons itself and writes nothing. Without a baseline the next sync takes the
  // Drive catalog without asking (Q12).
  onClearLocal: () => {
    // Reads of the old epoch are aborted, so the next pull does not wait for their deadline;
    // an upload already in flight finishes (its result is dropped by the epoch check).
    bumpSyncEpoch({ abortWrites: false });
    clearTimeout(syncDebounceTimer);
    pendingSync = null;
    state.catalog = newEmptyCatalog();
    sessionOnlyCovers.clear();
    storeCatalog(state.catalog);
    setActiveView(null); // an emptied device starts with "Mein Regal"
    recordBaseline(null, null); // also closes a shown conflict
    renderAll();
    refreshSyncBadge();
    notify(t('settings.data.cleared'));
  }
});

// --- Language (issue #24) ---
// The language is a per-device view setting like the theme: switching it applies at once, without
// a reload, and changes no catalog data, no stamp and starts no sync. Only Settings can be open
// meanwhile (every other dialog is modal); its typed, unsaved fields stay.
function switchLanguage(lang) {
  if (!LANGUAGES.includes(lang)) return;
  saveDeviceSetting({ language: lang }, 'the language'); // only an explicit choice is stored
  if (lang === getLanguage()) return;
  setLanguage(lang);
  // A catalog this device never saved nor synced is still the untouched new one: its default
  // sections follow the language. A saved catalog, or one an upload has sent (confirmed, in
  // flight or with its answer lost: pendingPushStamps), is never changed.
  const { driveFileId, lastSyncedLocalUpdatedAt, lastRemoteModifiedTime, pendingPushStamps } = state.settings;
  const synced = driveFileId || lastSyncedLocalUpdatedAt || lastRemoteModifiedTime || pendingPushStamps?.length > 0;
  if (!localStore.hasStoredCatalog() && !synced && state.catalog.items.length === 0) {
    state.catalog.shelf.sections = newEmptyCatalog().shelf.sections;
  }
  applyTranslations(document);
  // The nodes the code renders (CLAUDE.md, "UI strings").
  document.getElementById('sync-status-label').textContent = t(state.syncLabelKey);
  renderAll();
  renderConflictTexts();
  mediaModal.retranslate();
  settingsModal.retranslate();
  sortManager.retranslate();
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
  if (document.visibilityState !== 'visible') return;
  if (leavingTimer) {
    // Still here after leaving for Google: give up only once the trip had its full time.
    if (Date.now() - leavingSince < TRIP_LEAVE_TIMEOUT_MS) return;
    abandonTrip();
  }
  onAppResume();
});

// A pending fresh sync (Rule 2) runs when the last editor dialog closes.
document.querySelectorAll('dialog').forEach((dialog) => {
  dialog.addEventListener('close', flushPendingSync);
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
  if (e.target.matches('input, textarea, select') || document.querySelector('dialog[open]') || leavingTimer) return;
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
      console.warn('Service worker registration skipped:', err);
    });
  });
}

// Initial Render
refreshSyncBadge();
renderAll();
// js/i18n/boot.js hid the page for a non-German start until the catalog was applied.
document.documentElement.classList.remove('i18n-pending');
if (authReturn.outcome === 'success') {
  finishRedirectConnect();
} else if (!maybeAutoSync()) {
  startupAutoReconnect();
}
