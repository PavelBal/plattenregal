import { migrateCatalog } from '../schema.js';
import { DEFAULT_GEMINI_MODEL, migrateGeminiModel } from '../services/gemini-service.js';

const CATALOG_KEY = 'plattenregal_catalog_v2';
const SETTINGS_KEY = 'plattenregal_settings_v1';
const COVER_CACHE_NAME = 'plattenregal-covers-v1';

// Optional preset: a public OAuth Web Client ID (…apps.googleusercontent.com) that lets Drive
// sign-in work without entering one. Only a Client ID, never an API key, client secret or token.
// It must belong to the same Google Cloud project as the Client ID the existing devices use
// (drive.file access is per project), and it works only on the OAuth client's authorized
// JavaScript origins. A fallback at sign-in only: never copied into the settings, the catalog,
// exports or the Konfig-Code.
export const DEFAULT_GOOGLE_CLIENT_ID = '';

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
  // The sorting this device shows (schema v3). null means "Mein Regal". Device-local: not in
  // the catalog, catalog.json, exports or the Konfig-Code.
  activeSortingId: null,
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
      console.error('Fehler beim Laden des lokalen Katalogs:', err);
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
      return settings;
    } catch {
      return { ...DEFAULT_SETTINGS };
    }
  }

  saveSettings(settings) {
    localStorage.setItem(SETTINGS_KEY, JSON.stringify(settings));
  }

  // Local binary cover storage using Browser Cache API (avoids 5MB localStorage limit)
  _coverCacheUrl(itemId) {
    return new URL(`./_local_covers/${encodeURIComponent(itemId)}.jpg`, window.location.href).href;
  }

  async saveCoverBlob(itemId, blob) {
    if (!('caches' in window)) return false;
    const cache = await caches.open(COVER_CACHE_NAME);
    const resp = new Response(blob, {
      headers: { 'Content-Type': blob.type || 'image/jpeg' }
    });
    await cache.put(this._coverCacheUrl(itemId), resp);
    return true;
  }

  async getCoverBlob(itemId) {
    if (!('caches' in window)) return null;
    const cache = await caches.open(COVER_CACHE_NAME);
    const resp = await cache.match(this._coverCacheUrl(itemId));
    if (!resp) return null;
    return await resp.blob();
  }

  async deleteCoverBlob(itemId) {
    if (!('caches' in window)) return;
    const cache = await caches.open(COVER_CACHE_NAME);
    await cache.delete(this._coverCacheUrl(itemId));
  }
}
