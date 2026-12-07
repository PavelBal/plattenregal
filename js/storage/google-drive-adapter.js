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
    this._restoreSessionToken();
  }

  _restoreSessionToken() {
    try {
      const raw = sessionStorage.getItem(TOKEN_STORAGE_KEY);
      if (!raw) return;
      const parsed = JSON.parse(raw);
      if (parsed.accessToken && parsed.expiresAt > Date.now() + 30000) {
        this.accessToken = parsed.accessToken;
        this.tokenExpiresAt = parsed.expiresAt;
      } else {
        sessionStorage.removeItem(TOKEN_STORAGE_KEY);
      }
    } catch {
      // ignore
    }
  }

  _storeSessionToken(token, expiresInSec) {
    this.accessToken = token;
    this.tokenExpiresAt = Date.now() + Math.max(60, (expiresInSec || 3500) - 60) * 1000;
    try {
      sessionStorage.setItem(TOKEN_STORAGE_KEY, JSON.stringify({
        accessToken: this.accessToken,
        expiresAt: this.tokenExpiresAt
      }));
    } catch {
      // ignore
    }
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

  async signIn({ prompt = 'consent' } = {}) {
    if (!this.clientId) {
      throw new Error('Bitte zuerst eine Google OAuth Client-ID in den Einstellungen eintragen.');
    }
    if (!this.isGisLoaded()) {
      throw new Error('Google Identity Services Script konnte nicht geladen werden (Offline oder Adblocker?).');
    }

    return new Promise((resolve, reject) => {
      this.tokenClient = window.google.accounts.oauth2.initTokenClient({
        client_id: this.clientId,
        scope: DRIVE_SCOPE,
        callback: (resp) => {
          if (resp.error) {
            reject(new Error(`Google-Anmeldung fehlgeschlagen: ${resp.error}`));
            return;
          }
          this._storeSessionToken(resp.access_token, Number(resp.expires_in));
          resolve(this.accessToken);
        },
        error_callback: (err) => {
          reject(new Error(`Google-Anmeldung abgebrochen oder blockiert (${err?.type || 'unbekannt'}).`));
        }
      });
      this.tokenClient.requestAccessToken({ prompt });
    });
  }

  signOut() {
    const token = this.accessToken;
    this.accessToken = null;
    this.tokenExpiresAt = 0;
    sessionStorage.removeItem(TOKEN_STORAGE_KEY);
    if (token && window.google?.accounts?.oauth2?.revoke) {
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
      this.accessToken = null;
      this.tokenExpiresAt = 0;
      sessionStorage.removeItem(TOKEN_STORAGE_KEY);
      throw new Error('AUTH_EXPIRED');
    }
    if (!res.ok) {
      const errText = await res.text().catch(() => '');
      throw new Error(`Google Drive API Fehler (${res.status}): ${errText.slice(0, 200)}`);
    }
    return res;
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

  async pullCatalog(cached = {}) {
    const { folderId, coversFolderId } = await this.ensureFolderStructure(cached);

    let fileMeta = null;
    if (cached.driveFileId) {
      try {
        const meta = await this.getFileMetadata(cached.driveFileId);
        if (meta && !meta.trashed) fileMeta = meta;
      } catch {
        fileMeta = null;
      }
    }
    if (!fileMeta) {
      fileMeta = await this._findFile({ name: CATALOG_FILENAME, parentId: folderId });
    }
    if (!fileMeta) {
      return {
        exists: false,
        catalog: null,
        fileId: null,
        modifiedTime: null,
        folderId,
        coversFolderId
      };
    }

    const res = await this._fetchDrive(
      `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(fileMeta.id)}?alt=media`
    );
    const json = await res.json();
    return {
      exists: true,
      catalog: migrateCatalog(json),
      fileId: fileMeta.id,
      modifiedTime: fileMeta.modifiedTime,
      folderId,
      coversFolderId
    };
  }

  async pushCatalog(catalog, { cached = {}, force = false } = {}) {
    const { folderId, coversFolderId } = await this.ensureFolderStructure(cached);

    let fileId = cached.driveFileId || null;
    if (!fileId) {
      const existing = await this._findFile({ name: CATALOG_FILENAME, parentId: folderId });
      if (existing) fileId = existing.id;
    }

    // Conflict check before overwriting
    if (fileId && !force && cached.lastRemoteModifiedTime) {
      const remoteMeta = await this.getFileMetadata(fileId).catch(() => null);
      if (remoteMeta && !remoteMeta.trashed && remoteMeta.modifiedTime !== cached.lastRemoteModifiedTime) {
        const remote = await this.pullCatalog({ ...cached, driveFileId: fileId, driveFolderId: folderId, driveCoversFolderId: coversFolderId });
        throw new SyncConflictError(remote);
      }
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
