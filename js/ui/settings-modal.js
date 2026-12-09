import { DEFAULT_GEMINI_MODEL, migrateGeminiModel, testGeminiConnection } from '../services/gemini-service.js';

const CONFIG_CODE_PREFIX = 'PLATTENREGAL_CFG:';
// Whitespace (including no-break spaces and line breaks) and invisible characters that messengers,
// notes apps and keyboards insert into long strings. None of them occur in a Konfig-Code.
const SPACE_OR_INVISIBLE = /[\s\u00AD\u180E\u200B-\u200D\u2060\uFEFF]/g;

export const CONFIG_CODE_ERRORS = {
  empty: 'Kein Konfig-Code eingefügt.',
  'no-code': 'Das ist kein Konfig-Code. Er beginnt mit „PLATTENREGAL_CFG:“.',
  damaged: 'Der Konfig-Code ist unvollständig oder beschädigt. Bitte auf dem anderen Gerät neu kopieren und vollständig einfügen.',
  'no-data': 'Der Konfig-Code enthält weder Client-ID noch API-Key.'
};

export function encodeConfigCode(payload) {
  let binary = '';
  for (const byte of new TextEncoder().encode(JSON.stringify(payload))) binary += String.fromCharCode(byte);
  return CONFIG_CODE_PREFIX + btoa(binary);
}

function decodeConfigObject(base64) {
  try {
    const bytes = Uint8Array.from(atob(base64), (c) => c.charCodeAt(0));
    const value = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
    return value && typeof value === 'object' && !Array.isArray(value) ? value : null;
  } catch {
    return null;
  }
}

// Reads a Konfig-Code as it arrives from another device: spaces, line breaks and invisible
// characters anywhere, text before it and text right after it are ignored.
// Returns { ok: true, config } or { ok: false, reason } with a key of CONFIG_CODE_ERRORS.
export function parseConfigCode(raw) {
  const text = String(raw ?? '').replace(SPACE_OR_INVISIBLE, '');
  if (!text) return { ok: false, reason: 'empty' };
  const prefix = text.match(/PLATTENREGAL_CFG:/i);
  let rest;
  if (prefix) rest = text.slice(prefix.index + prefix[0].length);
  else if (/^[A-Za-z0-9+/]+={0,2}$/.test(text)) rest = text; // copied without its prefix
  else return { ok: false, reason: 'no-code' };
  const run = rest.match(/^[A-Za-z0-9+/]*={0,2}/)[0];
  // Text after the code (a word, now without the space before it) can stick to it. Shorter
  // runs decode to shorter byte prefixes, so the first object found is the code itself, and a
  // cut-off code never yields one.
  let parsed = null;
  for (let n = run.length; n > 0 && !parsed; n--) parsed = decodeConfigObject(run.slice(0, n));
  if (!parsed) return { ok: false, reason: 'damaged' };
  const field = (v) => (typeof v === 'string' ? v.trim() : '');
  const config = {
    googleClientId: field(parsed.googleClientId),
    geminiApiKey: field(parsed.geminiApiKey),
    geminiModel: migrateGeminiModel(parsed.geminiModel)
  };
  if (!config.googleClientId && !config.geminiApiKey) return { ok: false, reason: 'no-data' };
  return { ok: true, config };
}

export function setupSettingsModal({
  getState,
  onUpdateSettings,
  onConnectDrive,
  onSyncNow,
  onDisconnectDrive,
  onExportJson,
  onExportMarkdown,
  onImportJsonFile,
  onToggleTheme,
  onLoadDemo,
  onClearLocal,
  notify
}) {
  const dialog = document.getElementById('settings-modal');
  const clientIdInput = document.getElementById('setting-client-id');
  const autoSyncCheck = document.getElementById('setting-auto-sync');
  const geminiKeyInput = document.getElementById('setting-gemini-key');
  const geminiModelInput = document.getElementById('setting-gemini-model');
  const gdriveDetail = document.getElementById('gdrive-status-detail');
  const geminiTestRes = document.getElementById('gemini-test-result');
  const configCodeRes = document.getElementById('config-code-result');

  const btnConnect = document.getElementById('btn-gdrive-connect');
  const btnSyncNow = document.getElementById('btn-gdrive-sync-now');
  const btnDisconnect = document.getElementById('btn-gdrive-disconnect');

  function refreshView() {
    const { settings, driveConnected, driveNeedsReconnect } = getState();
    clientIdInput.value = settings.googleClientId || '';
    autoSyncCheck.checked = Boolean(settings.autoSync);
    geminiKeyInput.value = settings.geminiApiKey || '';
    geminiModelInput.value = settings.geminiModel || DEFAULT_GEMINI_MODEL;

    btnConnect.textContent = driveConnected ? 'Neu anmelden' : 'Mit Google verbinden';
    btnSyncNow.hidden = !driveConnected;
    // "Trennen" also in the reconnect state, so a device can be unlinked without signing in again.
    btnDisconnect.hidden = !(driveConnected || driveNeedsReconnect);

    if (driveConnected) {
      const last = settings.lastRemoteModifiedTime
        ? new Date(settings.lastRemoteModifiedTime).toLocaleString('de-DE')
        : 'noch nicht synchronisiert';
      gdriveDetail.textContent = `Verbunden mit Google Drive. Letzter Stand: ${last}`;
    } else if (settings.googleClientId) {
      gdriveDetail.textContent = 'Client-ID gespeichert, aktuell nicht verbunden.';
    } else {
      gdriveDetail.textContent = 'Noch nicht eingerichtet (Anleitung in README.md).';
    }
  }

  function saveFormSettings() {
    onUpdateSettings({
      googleClientId: clientIdInput.value.trim(),
      autoSync: autoSyncCheck.checked,
      geminiApiKey: geminiKeyInput.value.trim(),
      geminiModel: migrateGeminiModel(geminiModelInput.value)
    });
  }

  document.getElementById('btn-save-settings').addEventListener('click', () => {
    saveFormSettings();
    refreshView();
    notify('Einstellungen lokal gespeichert.', 'success');
  });

  btnConnect.addEventListener('click', async () => {
    // When already connected the button reads "Neu anmelden" and lets the user pick another account.
    const { driveConnected } = getState();
    saveFormSettings();
    await onConnectDrive({ connected: driveConnected });
    refreshView();
  });

  btnSyncNow.addEventListener('click', async () => {
    saveFormSettings();
    await onSyncNow();
    refreshView();
  });

  btnDisconnect.addEventListener('click', () => {
    onDisconnectDrive();
    refreshView();
  });

  document.getElementById('btn-test-gemini').addEventListener('click', async () => {
    saveFormSettings();
    const { settings } = getState();
    geminiTestRes.textContent = 'Prüfe…';
    try {
      const ok = await testGeminiConnection({
        apiKey: settings.geminiApiKey,
        model: settings.geminiModel
      });
      geminiTestRes.textContent = ok ? '✓ Verbindung erfolgreich' : 'Unerwartete Antwort';
    } catch (err) {
      geminiTestRes.textContent = `✕ ${err.message}`;
    }
  });

  // Quick device transfer config code
  document.getElementById('btn-copy-config-code').addEventListener('click', async () => {
    saveFormSettings();
    const { settings } = getState();
    const code = encodeConfigCode({
      googleClientId: settings.googleClientId,
      geminiApiKey: settings.geminiApiKey,
      geminiModel: settings.geminiModel
    });
    configCodeRes.textContent = '';
    try {
      await navigator.clipboard.writeText(code);
      const message = 'Konfig-Code in die Zwischenablage kopiert (enthält deinen API-Key – vertraulich behandeln).';
      configCodeRes.textContent = `✓ ${message}`;
      notify(message, 'success');
    } catch {
      prompt('Konfig-Code manuell kopieren:', code);
    }
  });

  document.getElementById('btn-import-config-code').addEventListener('click', () => {
    const raw = prompt('Konfig-Code vom anderen Gerät einfügen:');
    if (raw === null) return; // cancelled
    const result = parseConfigCode(raw);
    if (!result.ok) {
      const message = CONFIG_CODE_ERRORS[result.reason];
      configCodeRes.textContent = `✕ ${message}`;
      notify(message, 'error');
      return;
    }
    onUpdateSettings(result.config);
    refreshView();
    const { driveConnected } = getState();
    const message = result.config.googleClientId && !driveConnected
      ? 'Konfig-Code übernommen. Als Nächstes „Mit Google verbinden“, um deine Sammlung zu laden.'
      : 'Konfig-Code übernommen.';
    configCodeRes.textContent = `✓ ${message}`;
    notify(message, 'success');
  });

  document.getElementById('btn-export-json').addEventListener('click', onExportJson);
  document.getElementById('btn-export-md').addEventListener('click', onExportMarkdown);

  const importInput = document.getElementById('import-json-input');
  importInput.addEventListener('change', async () => {
    const file = importInput.files?.[0];
    if (!file) return;
    await onImportJsonFile(file);
    importInput.value = '';
  });

  document.getElementById('btn-toggle-theme').addEventListener('click', onToggleTheme);
  document.getElementById('btn-load-demo').addEventListener('click', () => {
    onLoadDemo();
    dialog.close();
  });
  document.getElementById('btn-clear-local').addEventListener('click', () => {
    if (!confirm('Lokalen Katalog wirklich vollständig leeren? (Deine Google-Drive-Datei bleibt bis zum nächsten Sync unberührt.)')) return;
    onClearLocal();
    dialog.close();
  });

  function open() {
    geminiTestRes.textContent = '';
    configCodeRes.textContent = '';
    refreshView();
    dialog.showModal();
  }

  return { open, refreshView };
}
