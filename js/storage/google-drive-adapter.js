import { migrateCatalog } from '../schema.js';
import { t } from '../i18n/i18n.js';

export const DRIVE_SCOPE = 'https://www.googleapis.com/auth/drive.file';
const FOLDER_NAME = 'Plattenregal';
const COVERS_SUBFOLDER = 'covers';
const CATALOG_FILENAME = 'catalog.json';
const TOKEN_STORAGE_KEY = 'plattenregal_gdrive_token';

// Deadlines per Drive request, including reading the response body. A request that misses its
// deadline is aborted and rejects with code 'TIMEOUT' (handled like a network error).
const DEADLINE_METADATA_MS = 20000; // file metadata, lookups by name, folders, account email
const DEADLINE_CATALOG_MS = 30000; // catalog.json download and upload
const DEADLINE_COVER_MS = 60000; // own cover photos: upload, download, delete

function requestError(code, message) {
  const err = new Error(message);
  err.code = code;
  return err;
}

// The Drive file changed since the state the caller decided on. Carries only that file's
// metadata; the caller decides again with a fresh sync instead of using a downloaded catalog.
export class SyncConflictError extends Error {
  constructor({ fileId, modifiedTime }) {
    super(t('drive.error.conflict'));
    this.name = 'SyncConflictError';
    this.fileId = fileId;
    this.modifiedTime = modifiedTime;
  }
}

export class GoogleDriveAdapter {
  constructor() {
    this.clientId = '';
    this.tokenClient = null;
    this.accessToken = null;
    this.tokenExpiresAt = 0;
    this._tokenGeneration = 0; // counts the tokens this adapter received (sign-in or redirect)
    this._inFlight = new Set(); // { controller, write, abort(code) } per running request
    this._restoreToken();
  }

  // The access token lives in localStorage until it expires (~1 h), so an installed PWA that
  // starts a new session on every launch stays connected. Every storage access is guarded:
  // blocked storage (privacy modes, SecurityError on the global itself) must not break the app.
  _restoreToken() {
    // Older versions kept the token in sessionStorage; such an entry is removed, never adopted.
    try {
      globalThis.sessionStorage?.removeItem(TOKEN_STORAGE_KEY);
    } catch {
      // ignore
    }
    try {
      const raw = globalThis.localStorage?.getItem(TOKEN_STORAGE_KEY);
      if (!raw) return;
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed.accessToken === 'string' && parsed.accessToken
        && Number(parsed.expiresAt) > Date.now() + 30000) {
        this.accessToken = parsed.accessToken;
        this.tokenExpiresAt = Number(parsed.expiresAt);
        return;
      }
    } catch {
      // malformed entry or blocked storage: dropped below
    }
    this._removeStoredToken();
  }

  _readStoredAccessToken() {
    try {
      const raw = globalThis.localStorage?.getItem(TOKEN_STORAGE_KEY);
      return raw ? JSON.parse(raw)?.accessToken || null : null;
    } catch {
      return null;
    }
  }

  _removeStoredToken() {
    try {
      globalThis.localStorage?.removeItem(TOKEN_STORAGE_KEY);
    } catch {
      // ignore
    }
  }

  _storeToken(token, expiresInSec, { persist = true } = {}) {
    this.accessToken = token;
    this.tokenExpiresAt = Date.now() + Math.max(60, (Number(expiresInSec) || 3500) - 60) * 1000;
    this._tokenGeneration++;
    if (persist) this._persistToken();
  }

  _persistToken() {
    try {
      globalThis.localStorage?.setItem(TOKEN_STORAGE_KEY, JSON.stringify({
        accessToken: this.accessToken,
        expiresAt: this.tokenExpiresAt
      }));
    } catch {
      // ignore (storage full or blocked): the token still works for this session
    }
  }

  // onlyIfOwn: leave the stored token alone when another tab has already replaced it
  // (used on 401, where this tab's token may simply be older than the stored one).
  _clearToken({ onlyIfOwn = false } = {}) {
    const own = this.accessToken;
    this.accessToken = null;
    this.tokenExpiresAt = 0;
    if (onlyIfOwn && this._readStoredAccessToken() !== own) return;
    this._removeStoredToken();
  }

  // A token from the automatic reconnect's redirect (CLAUDE.md invariant 6): held in memory only
  // until its account check passes (keepToken()), so a reload or an abandoned check never leaves an
  // unchecked token behind. Returns its generation for keepToken() and forgetToken().
  adoptToken(accessToken, expiresInSec) {
    this._storeToken(accessToken, expiresInSec, { persist: false });
    return this._tokenGeneration;
  }

  // The adopted token passed its check: stored like one from signIn() (plattenregal_gdrive_token),
  // unless a newer token replaced it meanwhile.
  keepToken(generation) {
    if (generation !== this._tokenGeneration || !this.accessToken) return false;
    this._persistToken();
    return true;
  }

  // Drops the token of that generation on this device without revoking it (a redirect token for
  // another account: revoking would sign that account out of this app everywhere). A newer token
  // (another sign-in meanwhile) stays. Returns whether a token was dropped.
  forgetToken(generation) {
    if (generation !== this._tokenGeneration || !this.accessToken) return false;
    this._clearToken({ onlyIfOwn: true });
    return true;
  }

  tokenGeneration() {
    return this._tokenGeneration;
  }

  hasRequestsInFlight() {
    return this._inFlight.size > 0;
  }

  isGisLoaded() {
    return typeof window !== 'undefined' && Boolean(window.google?.accounts?.oauth2);
  }

  isConnected() {
    return Boolean(this.accessToken && Date.now() < this.tokenExpiresAt);
  }

  // When the current token stops counting as valid (ms since the epoch), or 0 without one.
  tokenExpiresAtMs() {
    return this.isConnected() ? this.tokenExpiresAt : 0;
  }

  init(clientId) {
    this.clientId = (clientId || '').trim();
    this.tokenClient = null;
  }

  // Must be called directly from a user gesture (click): GIS opens a popup. prompt '' only shows
  // the consent screen when Google needs it; 'select_account' lets the user pick another account.
  async signIn({ prompt = '', loginHint = '' } = {}) {
    if (!this.clientId) {
      throw new Error(t('drive.error.noClientId'));
    }
    if (!this.isGisLoaded()) {
      throw new Error(t('drive.error.gisMissing'));
    }

    const hint = (loginHint || '').trim();
    return new Promise((resolve, reject) => {
      const config = {
        client_id: this.clientId,
        scope: DRIVE_SCOPE,
        callback: (resp) => {
          if (resp.error) {
            reject(new Error(t('drive.error.signInFailed', { error: resp.error })));
            return;
          }
          this._storeToken(resp.access_token, resp.expires_in);
          resolve(this.accessToken);
        },
        error_callback: (err) => {
          reject(new Error(t('drive.error.signInCancelled', { type: err?.type || t('drive.error.unknownType') })));
        }
      };
      const overrides = { prompt };
      if (hint) overrides.login_hint = hint;
      this.tokenClient = window.google.accounts.oauth2.initTokenClient(config);
      this.tokenClient.requestAccessToken(overrides);
    });
  }

  signOut() {
    const token = this.accessToken;
    this._clearToken();
    if (token && typeof window !== 'undefined' && window.google?.accounts?.oauth2?.revoke) {
      window.google.accounts.oauth2.revoke(token, () => {});
    }
  }

  // One Drive request with its own AbortController. The deadline stays armed until the body is
  // read and parsed (parse: 'json' | 'blob' | 'none'); the parsed body is returned. A missed
  // deadline rejects with code 'TIMEOUT', abortInFlight() with code 'ABORTED'.
  async _fetchDrive(url, options = {}, { timeoutMs = DEADLINE_METADATA_MS, parse = 'json' } = {}) {
    if (!this.isConnected()) {
      throw new Error('AUTH_EXPIRED');
    }
    const headers = new Headers(options.headers || {});
    headers.set('Authorization', `Bearer ${this.accessToken}`);
    const controller = new AbortController();
    let stopped = null; // 'TIMEOUT' | 'ABORTED'
    const entry = {
      write: (options.method || 'GET') !== 'GET',
      abort: (code) => {
        if (stopped) return;
        stopped = code;
        controller.abort();
      }
    };
    const timer = setTimeout(() => entry.abort('TIMEOUT'), timeoutMs);
    this._inFlight.add(entry);
    try {
      const res = await fetch(url, { ...options, headers, signal: controller.signal });
      if (res.status === 401) {
        this._clearToken({ onlyIfOwn: true });
        throw new Error('AUTH_EXPIRED');
      }
      if (!res.ok) {
        const errText = await res.text().catch(() => '');
        if (stopped) throw new Error(stopped);
        const err = new Error(t('drive.error.api', { status: res.status, details: errText.slice(0, 200) }));
        err.status = res.status;
        throw err;
      }
      let body = null;
      if (parse === 'json') body = await res.json();
      else if (parse === 'blob') body = await res.blob();
      // A deadline that fired while the body was parsed still counts.
      if (stopped) throw new Error(stopped);
      return body;
    } catch (err) {
      if (stopped === 'TIMEOUT') throw requestError('TIMEOUT', t('drive.error.timeout'));
      if (stopped === 'ABORTED') throw requestError('ABORTED', t('drive.error.aborted'));
      throw err;
    } finally {
      clearTimeout(timer);
      this._inFlight.delete(entry);
    }
  }

  // Aborts running Drive requests ("Trennen", account switch, clear). includeWrites: false
  // leaves uploads, folder creation and deletions running (a clear keeps an upload in flight).
  abortInFlight({ includeWrites = true } = {}) {
    for (const entry of [...this._inFlight]) {
      if (includeWrites || !entry.write) entry.abort('ABORTED');
    }
  }

  // Email of the signed-in Google account, used only as login_hint for a silent reconnect.
  // Returns '' on any error (offline, missing scope, unexpected payload).
  async getAccountEmail() {
    try {
      const data = await this._fetchDrive('https://www.googleapis.com/drive/v3/about?fields=user(emailAddress)');
      const email = data?.user?.emailAddress;
      return typeof email === 'string' ? email : '';
    } catch {
      return '';
    }
  }

  async _findFile({ name, mimeType = null, parentId = null }) {
    const parts = [
      `name = '${name.replace(/\\/g, '\\\\').replace(/'/g, "\\'")}'`,
      'trashed = false'
    ];
    if (mimeType) parts.push(`mimeType = '${mimeType}'`);
    if (parentId) parts.push(`'${parentId}' in parents`);

    const q = encodeURIComponent(parts.join(' and '));
    const url = `https://www.googleapis.com/drive/v3/files?q=${q}&fields=files(id,name,modifiedTime)&orderBy=modifiedTime desc&pageSize=5`;
    const data = await this._fetchDrive(url);
    return data.files?.[0] || null;
  }

  async _createFolder(name, parentId = null) {
    const metadata = {
      name,
      mimeType: 'application/vnd.google-apps.folder'
    };
    if (parentId) metadata.parents = [parentId];

    return await this._fetchDrive('https://www.googleapis.com/drive/v3/files?fields=id,name', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(metadata)
    });
  }

  async ensureFolderStructure(cached = {}) {
    let folderId = cached.driveFolderId || null;
    let coversFolderId = cached.driveCoversFolderId || null;

    // Validate or find root folder
    if (!folderId) {
      const existing = await this._findFile({
        name: FOLDER_NAME,
        mimeType: 'application/vnd.google-apps.folder'
      });
      folderId = existing ? existing.id : (await this._createFolder(FOLDER_NAME)).id;
    }

    if (!coversFolderId) {
      const existingCovers = await this._findFile({
        name: COVERS_SUBFOLDER,
        mimeType: 'application/vnd.google-apps.folder',
        parentId: folderId
      });
      coversFolderId = existingCovers
        ? existingCovers.id
        : (await this._createFolder(COVERS_SUBFOLDER, folderId)).id;
    }

    return { folderId, coversFolderId };
  }

  async getFileMetadata(fileId) {
    return await this._fetchDrive(
      `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(fileId)}?fields=id,name,modifiedTime,trashed`
    );
  }

  // Metadata of the live catalog.json, or null. A deleted (404) or trashed cached file counts as
  // missing and the file is looked up by name instead (the lookup skips trashed files). Other
  // errors propagate: without the remote state no sync decision or conflict check can run.
  async _resolveCatalogFile(cachedFileId, folderId) {
    if (cachedFileId) {
      const meta = await this.getFileMetadata(cachedFileId).catch((err) => {
        if (err?.status === 404) return null;
        throw err;
      });
      if (meta && !meta.trashed) return meta;
    }
    return await this._findFile({ name: CATALOG_FILENAME, parentId: folderId });
  }

  // Resolves folder and catalog file and returns metadata only (no catalog download), so a sync
  // where nothing changed costs no transfer.
  async getRemoteState(cached = {}) {
    const { folderId, coversFolderId } = await this.ensureFolderStructure(cached);
    const fileMeta = await this._resolveCatalogFile(cached.driveFileId, folderId);
    return {
      exists: Boolean(fileMeta),
      fileId: fileMeta?.id || null,
      modifiedTime: fileMeta?.modifiedTime || null,
      folderId,
      coversFolderId
    };
  }

  async downloadCatalog(fileId) {
    const json = await this._fetchDrive(
      `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(fileId)}?alt=media`,
      {},
      { timeoutMs: DEADLINE_CATALOG_MS }
    );
    return migrateCatalog(json);
  }

  async pushCatalog(catalog, { cached = {}, force = false } = {}) {
    const { folderId, coversFolderId } = await this.ensureFolderStructure(cached);

    // Resolved right before the upload, also with force: a trashed file is never patched.
    const remoteMeta = await this._resolveCatalogFile(cached.driveFileId, folderId);
    const fileId = remoteMeta?.id || null;

    // Conflict check before overwriting an existing file (force skips only this comparison).
    // cached.lastRemoteModifiedTime is the remote state the caller decided on: the baseline, or
    // the modifiedTime the sync or the conflict dialog saw. A missing value (first connect, after
    // "Trennen" or an account switch) never matches, so an unseen remote file raises a conflict.
    if (fileId && !force && remoteMeta.modifiedTime !== cached.lastRemoteModifiedTime) {
      throw new SyncConflictError({ fileId, modifiedTime: remoteMeta.modifiedTime });
    }

    const boundary = `plattenregal_${Date.now().toString(36)}`;
    const metadata = fileId
      ? { name: CATALOG_FILENAME, mimeType: 'application/json' }
      : { name: CATALOG_FILENAME, mimeType: 'application/json', parents: [folderId] };

    const cleanBody = JSON.stringify(catalog, null, 2);
    const multipartBody = [
      `--${boundary}`,
      'Content-Type: application/json; charset=UTF-8',
      '',
      JSON.stringify(metadata),
      `--${boundary}`,
      'Content-Type: application/json',
      '',
      cleanBody,
      `--${boundary}--`
    ].join('\r\n');

    const url = fileId
      ? `https://www.googleapis.com/upload/drive/v3/files/${encodeURIComponent(fileId)}?uploadType=multipart&fields=id,modifiedTime`
      : 'https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&fields=id,modifiedTime';

    const uploaded = await this._fetchDrive(url, {
      method: fileId ? 'PATCH' : 'POST',
      headers: { 'Content-Type': `multipart/related; boundary=${boundary}` },
      body: multipartBody
    }, { timeoutMs: DEADLINE_CATALOG_MS });

    return {
      fileId: uploaded.id,
      modifiedTime: uploaded.modifiedTime,
      folderId,
      coversFolderId
    };
  }

  async uploadCover(itemId, blob, { cached = {}, existingDriveFileId = null } = {}) {
    const { coversFolderId } = await this.ensureFolderStructure(cached);
    const filename = `${itemId}.jpg`;
    const boundary = `plattenregal_cov_${Date.now().toString(36)}`;

    let targetFileId = existingDriveFileId;
    if (!targetFileId) {
      const existing = await this._findFile({ name: filename, parentId: coversFolderId });
      if (existing) targetFileId = existing.id;
    }

    const metadata = targetFileId
      ? { name: filename, mimeType: 'image/jpeg' }
      : { name: filename, mimeType: 'image/jpeg', parents: [coversFolderId] };

    const metaPart = [
      `--${boundary}`,
      'Content-Type: application/json; charset=UTF-8',
      '',
      JSON.stringify(metadata),
      `--${boundary}`,
      `Content-Type: ${blob.type || 'image/jpeg'}`,
      '',
      ''
    ].join('\r\n');

    const closingPart = `\r\n--${boundary}--`;
    const bodyBlob = new Blob([metaPart, blob, closingPart], {
      type: `multipart/related; boundary=${boundary}`
    });

    const url = targetFileId
      ? `https://www.googleapis.com/upload/drive/v3/files/${encodeURIComponent(targetFileId)}?uploadType=multipart&fields=id`
      : 'https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&fields=id';

    const uploaded = await this._fetchDrive(url, {
      method: targetFileId ? 'PATCH' : 'POST',
      headers: { 'Content-Type': `multipart/related; boundary=${boundary}` },
      body: bodyBlob
    }, { timeoutMs: DEADLINE_COVER_MS });
    return uploaded.id;
  }

  async downloadCover(driveFileId) {
    return await this._fetchDrive(
      `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(driveFileId)}?alt=media`,
      {},
      { timeoutMs: DEADLINE_COVER_MS, parse: 'blob' }
    );
  }

  async deleteCover(driveFileId) {
    if (!driveFileId || !this.isConnected()) return;
    try {
      await this._fetchDrive(
        `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(driveFileId)}`,
        { method: 'DELETE' },
        { timeoutMs: DEADLINE_COVER_MS, parse: 'none' }
      );
    } catch {
      // Ignore if already deleted
    }
  }
}
