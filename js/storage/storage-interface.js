import { migrateCatalog } from '../schema.js';
import { DEFAULT_GEMINI_MODEL, migrateGeminiModel } from '../services/gemini-service.js';

const CATALOG_KEY = 'plattenregal_catalog_v2';
// Also read by js/i18n/boot.js (a classic script, it repeats the value; tests/i18n.test.mjs checks it).
export const SETTINGS_KEY = 'plattenregal_settings_v1';
const COVER_CACHE_NAME = 'plattenregal-covers-v1';
const COVER_VERSION_HEADER = 'X-Cover-Version';

// Optional preset: a public OAuth Web Client ID (…apps.googleusercontent.com) that lets Drive
// sign-in work without entering one. Only a Client ID, never an API key, client secret or token.
// It must belong to the same Google Cloud project as the Client ID the existing devices use
// (drive.file access is per project), and it works only on the OAuth client's authorized
// JavaScript origins. A fallback at sign-in only: never copied into the settings, the catalog,
// exports or the Konfig-Code.
export const DEFAULT_GOOGLE_CLIENT_ID = '697663404568-djglb2c848v121bmgmbr4uff6nas1ghp.apps.googleusercontent.com';

const trimmed = (value) => (typeof value === 'string' ? value.trim() : '');

// Where the sign-in Client ID comes from: 'entered' (settings), 'preset' or null (none).
export function googleClientIdSource(settings, preset = DEFAULT_GOOGLE_CLIENT_ID) {
  if (trimmed(settings?.googleClientId)) return 'entered';
  return trimmed(preset) ? 'preset' : null;
}

// The Client ID used for sign-in: the one entered in the settings, otherwise the preset.
export function effectiveGoogleClientId(settings, preset = DEFAULT_GOOGLE_CLIENT_ID) {
  const source = googleClientIdSource(settings, preset);
  if (source === 'entered') return trimmed(settings.googleClientId);
  return source === 'preset' ? trimmed(preset) : '';
}

export const DEFAULT_SETTINGS = {
  googleClientId: '',
  geminiApiKey: '',
  geminiModel: DEFAULT_GEMINI_MODEL,
  autoSync: true,
  driveFileId: null,
  driveFolderId: null,
  driveCoversFolderId: null,
  // Sync baseline: Drive modifiedTime and local catalog.updatedAt after the last successful
  // pull or push. Device-local, never part of catalog.json.
  lastRemoteModifiedTime: null,
  lastSyncedLocalUpdatedAt: null,
  // Pending uploads: one entry per catalog upload attempt whose answer has not arrived, holding
  // the snapshot's updatedAt (a retry of the same snapshot adds another entry). Newest last, at
  // most MAX_PENDING_PUSH_STAMPS entries (sync-decision.js). Device-local like the baseline: not
  // in the catalog, catalog.json, exports or the Konfig-Code. Cleared by every sync epoch change.
  pendingPushStamps: [],
  // Google account email, used only as login_hint when reconnecting. Device-local, never in
  // the Konfig-Code, the catalog or exports.
  driveAccountHint: '',
  // Automatic reconnect by redirect (js/core/drive-redirect.js): null (not armed) or
  // { clientKey, blocked, strikes, lastTripAt, pending }. Only a successful connect arms it.
  // Device-local: not in the catalog, catalog.json, exports or the Konfig-Code.
  driveAutoReconnect: null,
  // The sorting this device shows (schema v3). null means "Mein Regal". Device-local: not in
  // the catalog, catalog.json, exports or the Konfig-Code.
  activeSortingId: null,
  // The UI language this device chose ('de' | 'en'); null: not chosen, the browser language
  // decides at each start (detectLanguage()). Device-local: not in the catalog, catalog.json,
  // exports or the Konfig-Code.
  language: null,
  theme: 'dark',
  viewMode: 'grid'
};

export class LocalStorageAdapter {
  loadCatalog() {
    try {
      const raw = localStorage.getItem(CATALOG_KEY);
      if (!raw) return null;
      return migrateCatalog(JSON.parse(raw));
    } catch (err) {
      console.error('Could not load the local catalog:', err);
      return null;
    }
  }

  // Schema v2 kept the active sorting in the catalog. Reads it from the stored catalog as it is,
  // before migrateCatalog() drops it, so main.js can move it into this device's settings.
  loadLegacyActiveSortingId() {
    try {
      const raw = localStorage.getItem(CATALOG_KEY);
      const id = raw ? JSON.parse(raw)?.activeSortingId : null;
      return typeof id === 'string' && id ? id : null;
    } catch {
      return null;
    }
  }

  saveCatalog(catalog) {
    localStorage.setItem(CATALOG_KEY, JSON.stringify(catalog));
  }

  // Whether this device has ever saved a catalog (any edit, pull, import, demo or clear saves one).
  hasStoredCatalog() {
    try {
      return localStorage.getItem(CATALOG_KEY) !== null;
    } catch {
      return false;
    }
  }

  clearCatalog() {
    localStorage.removeItem(CATALOG_KEY);
  }

  loadSettings() {
    try {
      const raw = localStorage.getItem(SETTINGS_KEY);
      if (!raw) return { ...DEFAULT_SETTINGS };
      const settings = { ...DEFAULT_SETTINGS, ...JSON.parse(raw) };
      // A browser that saved the old default model would otherwise keep a model new API keys cannot use.
      settings.geminiModel = migrateGeminiModel(settings.geminiModel);
      if (settings.language !== 'de' && settings.language !== 'en') settings.language = null;
      return settings;
    } catch {
      return { ...DEFAULT_SETTINGS };
    }
  }

  saveSettings(settings) {
    localStorage.setItem(SETTINGS_KEY, JSON.stringify(settings));
  }

  // Local binary cover storage using Browser Cache API (avoids 5MB localStorage limit).
  // Each entry carries the item's coverUpdatedAt in the X-Cover-Version header (URI-encoded);
  // entries from before schema v4 have none and read as version null.
  _coverCacheUrl(itemId) {
    return new URL(`./_local_covers/${encodeURIComponent(itemId)}.jpg`, window.location.href).href;
  }

  // The cover cache, or null where the Cache API is missing or refuses (e.g. private browsing).
  async _openCoverCache() {
    if (!('caches' in window)) return null;
    try {
      return await caches.open(COVER_CACHE_NAME);
    } catch (err) {
      if (!this._coverCacheWarned) console.warn('Cover cache not available:', err);
      this._coverCacheWarned = true; // once: every render reads the cache
      return null;
    }
  }

  // Writes and deletes of one item's entry run one after another: the Cache API does not order
  // overlapping put() calls, so an older write could otherwise land after a newer one. A failed
  // write does not stop the next.
  _queueCoverWrite(itemId, task) {
    if (!this._coverWrites) this._coverWrites = new Map();
    const previous = this._coverWrites.get(itemId) || Promise.resolve();
    const run = previous.then(task, task);
    const tail = run.catch(() => {});
    this._coverWrites.set(itemId, tail);
    tail.then(() => {
      if (this._coverWrites.get(itemId) === tail) this._coverWrites.delete(itemId);
    });
    return run;
  }

  // guard: optional check, run when the queued write starts, right before the put with no await
  // in between. Returns 'saved', 'refused' (the guard said no: nothing written) or 'unavailable'
  // (no Cache API, or it failed, also for a version that cannot be encoded: the caller may still
  // use the blob in memory).
  saveCoverBlob(itemId, blob, version = null, { guard } = {}) {
    return this._queueCoverWrite(itemId, async () => {
      const cache = await this._openCoverCache();
      if (!cache) return 'unavailable';
      if (guard && !guard()) return 'refused';
      try {
        const headers = { 'Content-Type': blob.type || 'image/jpeg' };
        if (version) headers[COVER_VERSION_HEADER] = encodeURIComponent(version);
        await cache.put(this._coverCacheUrl(itemId), new Response(blob, { headers }));
        return 'saved';
      } catch (err) {
        console.warn('Could not store a cover in the cache:', err);
        return 'unavailable';
      }
    });
  }

  // Returns { blob, version }, or null (no entry, or the cache is unavailable).
  async getCoverBlob(itemId) {
    const cache = await this._openCoverCache();
    if (!cache) return null;
    try {
      const resp = await cache.match(this._coverCacheUrl(itemId));
      if (!resp) return null;
      const header = resp.headers.get(COVER_VERSION_HEADER);
      let version = null;
      try {
        version = header ? decodeURIComponent(header) : null;
      } catch {
        version = null; // malformed header: treated like a legacy entry
      }
      return { blob: await resp.blob(), version };
    } catch (err) {
      console.warn('Could not read a cover from the cache:', err);
      return null;
    }
  }

  // guard: as in saveCoverBlob(); queued with the item's writes. Returns true when the delete ran.
  deleteCoverBlob(itemId, { guard } = {}) {
    return this._queueCoverWrite(itemId, async () => {
      const cache = await this._openCoverCache();
      if (!cache) return false;
      if (guard && !guard()) return false;
      try {
        await cache.delete(this._coverCacheUrl(itemId));
        return true;
      } catch (err) {
        console.warn('Could not delete a cover from the cache:', err);
        return false;
      }
    });
  }

  // Item IDs of all cached own photos (for the prune after a pull).
  async listCoverIds() {
    const cache = await this._openCoverCache();
    if (!cache) return [];
    const prefix = new URL('./_local_covers/', window.location.href).href;
    const ids = [];
    let requests = [];
    try {
      requests = await cache.keys();
    } catch (err) {
      console.warn('Could not read the cover cache:', err);
      return [];
    }
    for (const req of requests) {
      if (!req.url.startsWith(prefix) || !req.url.endsWith('.jpg')) continue;
      try {
        ids.push(decodeURIComponent(req.url.slice(prefix.length, -'.jpg'.length)));
      } catch {
        // not one of ours
      }
    }
    return ids;
  }
}
