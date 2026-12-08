import { migrateCatalog } from '../schema.js';

const DRIVE_SCOPE = 'https://www.googleapis.com/auth/drive.file';
const FOLDER_NAME = 'Plattenregal';
const COVERS_SUBFOLDER = 'covers';
const CATALOG_FILENAME = 'catalog.json';
const TOKEN_STORAGE_KEY = 'plattenregal_gdrive_token';

export class SyncConflictError extends Error {
  constructor(remotePayload) {
    super('Die Datenbank auf Google Drive wurde zwischenzeitlich von einem anderen Gerät geändert.');
    this.name = 'SyncConflictError';
    this.remotePayload = remotePayload;
  }
}

export class GoogleDriveAdapter {
  constructor() {
    this.clientId = '';
    this.tokenClient = null;
    this.accessToken = null;
    this.tokenExpiresAt = 0;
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

  _storeToken(token, expiresInSec) {
    this.accessToken = token;
    this.tokenExpiresAt = Date.now() + Math.max(60, (Number(expiresInSec) || 3500) - 60) * 1000;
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

  isGisLoaded() {
    return typeof window !== 'undefined' && Boolean(window.google?.accounts?.oauth2);
  }

  isConnected() {
    return Boolean(this.accessToken && Date.now() < this.tokenExpiresAt);
  }

  init(clientId) {
    this.clientId = (clientId || '').trim();
    this.tokenClient = null;
  }

  // Must be called directly from a user gesture (click): GIS opens a popup. prompt '' only shows
  // the consent screen when Google needs it; 'select_account' lets the user pick another account.
  async signIn({ prompt = '', loginHint = '' } = {}) {
    if (!this.clientId) {
      throw new Error('Bitte zuerst eine Google OAuth Client-ID in den Einstellungen eintragen.');
    }
    if (!this.isGisLoaded()) {
      throw new Error('Google Identity Services Script konnte nicht geladen werden (Offline oder Adblocker?).');
    }

    const hint = (loginHint || '').trim();
    return new Promise((resolve, reject) => {
      const config = {
        client_id: this.clientId,
        scope: DRIVE_SCOPE,
        callback: (resp) => {
          if (resp.error) {
            reject(new Error(`Google-Anmeldung fehlgeschlagen: ${resp.error}`));
            return;
          }
          this._storeToken(resp.access_token, resp.expires_in);
          resolve(this.accessToken);
        },
        error_callback: (err) => {
          reject(new Error(`Google-Anmeldung abgebrochen oder blockiert (${err?.type || 'unbekannt'}).`));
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

  async _fetchDrive(url, options = {}) {
    if (!this.isConnected()) {
      throw new Error('AUTH_EXPIRED');
    }
    const headers = new Headers(options.headers || {});
    headers.set('Authorization', `Bearer ${this.accessToken}`);
    const res = await fetch(url, { ...options, headers });
    if (res.status === 401) {
      this._clearToken({ onlyIfOwn: true });
      throw new Error('AUTH_EXPIRED');
    }
    if (!res.ok) {
      const errText = await res.text().catch(() => '');
      const err = new Error(`Google Drive API Fehler (${res.status}): ${errText.slice(0, 200)}`);
      err.status = res.status;
      throw err;
    }
    return res;
  }

  // Email of the signed-in Google account, used only as login_hint for a silent reconnect.
  // Returns '' on any error (offline, missing scope, unexpected payload).
  async getAccountEmail() {
    try {
      const res = await this._fetchDrive('https://www.googleapis.com/drive/v3/about?fields=user(emailAddress)');
      const data = await res.json();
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
    const res = await this._fetchDrive(url);
    const data = await res.json();
    return data.files?.[0] || null;
  }

  async _createFolder(name, parentId = null) {
    const metadata = {
      name,
      mimeType: 'application/vnd.google-apps.folder'
    };
    if (parentId) metadata.parents = [parentId];

    const res = await this._fetchDrive('https://www.googleapis.com/drive/v3/files?fields=id,name', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(metadata)
    });
    return await res.json();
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
    const res = await this._fetchDrive(
      `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(fileId)}?fields=id,name,modifiedTime,trashed`
    );
    return await res.json();
  }

  // Resolves folder and catalog file and returns metadata only (no catalog download), so a sync
  // where nothing changed costs no transfer. A trashed or deleted cached file is dropped and the
  // file is looked up by name instead (the lookup skips trashed files). Other errors propagate.
  async getRemoteState(cached = {}) {
    const { folderId, coversFolderId } = await this.ensureFolderStructure(cached);

    let fileMeta = null;
    if (cached.driveFileId) {
      fileMeta = await this.getFileMetadata(cached.driveFileId).catch((err) => {
        if (err?.status === 404) return null;
        throw err;
      });
      if (fileMeta?.trashed) fileMeta = null;
    }
    if (!fileMeta) {
      fileMeta = await this._findFile({ name: CATALOG_FILENAME, parentId: folderId });
    }
    return {
      exists: Boolean(fileMeta),
      fileId: fileMeta?.id || null,
      modifiedTime: fileMeta?.modifiedTime || null,
      folderId,
      coversFolderId
    };
  }

  async downloadCatalog(fileId) {
    const res = await this._fetchDrive(
      `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(fileId)}?alt=media`
    );
    return migrateCatalog(await res.json());
  }

  // Metadata plus the downloaded catalog (null when no file exists).
  async pullCatalog(cached = {}) {
    const state = await this.getRemoteState(cached);
    const catalog = state.exists ? await this.downloadCatalog(state.fileId) : null;
    return { ...state, catalog };
  }

  async pushCatalog(catalog, { cached = {}, force = false } = {}) {
    const { folderId, coversFolderId } = await this.ensureFolderStructure(cached);

    let fileId = cached.driveFileId || null;
    let remoteMeta = null;
    if (fileId && !force) {
      // Without the remote state the conflict check cannot run: abort instead of overwriting
      // blindly. A deleted or trashed file counts as missing and is looked up by name below.
      remoteMeta = await this.getFileMetadata(fileId).catch((err) => {
        if (err?.status === 404) return null;
        throw err;
      });
      if (!remoteMeta || remoteMeta.trashed) {
        fileId = null;
        remoteMeta = null;
      }
    }
    if (!fileId) {
      const existing = await this._findFile({ name: CATALOG_FILENAME, parentId: folderId });
      if (existing) {
        fileId = existing.id;
        remoteMeta = existing;
      }
    }

    // Conflict check before overwriting an existing file. A missing baseline (first connect,
    // after "Trennen" or an account switch, or a failed first pull) never matches the remote
    // modifiedTime, so an unseen remote file raises a conflict instead of being overwritten.
    if (fileId && !force && remoteMeta && remoteMeta.modifiedTime !== cached.lastRemoteModifiedTime) {
      const remote = await this.pullCatalog({ ...cached, driveFileId: fileId, driveFolderId: folderId, driveCoversFolderId: coversFolderId });
      throw new SyncConflictError(remote);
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

    const res = await this._fetchDrive(url, {
      method: fileId ? 'PATCH' : 'POST',
      headers: { 'Content-Type': `multipart/related; boundary=${boundary}` },
      body: multipartBody
    });
    const uploaded = await res.json();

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

    const res = await this._fetchDrive(url, {
      method: targetFileId ? 'PATCH' : 'POST',
      headers: { 'Content-Type': `multipart/related; boundary=${boundary}` },
      body: bodyBlob
    });
    const uploaded = await res.json();
    return uploaded.id;
  }

  async downloadCover(driveFileId) {
    const res = await this._fetchDrive(
      `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(driveFileId)}?alt=media`
    );
    return await res.blob();
  }

  async deleteCover(driveFileId) {
    if (!driveFileId || !this.isConnected()) return;
    try {
      await this._fetchDrive(
        `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(driveFileId)}`,
        { method: 'DELETE' }
      );
    } catch {
      // Ignore if already deleted
    }
  }
}
