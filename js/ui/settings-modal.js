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
const CONFIG_SAVE_ERROR = 'Die Einstellungen ließen sich auf diesem Gerät nicht speichern (Browser-Speicher voll oder gesperrt).';

const PRESET_CLIENT_ID_PLACEHOLDER = 'Voreingestellt – eigene Client-ID optional';
const PRESET_CLIENT_ID_STATUS = 'Voreingestellte Client-ID aktiv, aktuell nicht verbunden.';
const NO_CLIENT_ID_STATUS = 'Noch nicht eingerichtet. Anleitung: „?“ neben der Client-ID.';

// What the Konfig-Code carries: only the Client ID entered on this device (never the preset),
// the Gemini API key and model. No token, account email, Drive IDs or sync baseline.
export function configCodePayload(settings) {
  return {
    googleClientId: settings.googleClientId || '',
    geminiApiKey: settings.geminiApiKey || '',
    geminiModel: settings.geminiModel || DEFAULT_GEMINI_MODEL
  };
}

// The settings an imported Konfig-Code changes. A code without a Client ID (copied on a device that
// uses the preset or has none) keeps the Client ID entered here instead of clearing it.
export function configImportPatch(config) {
  const patch = { ...config };
  if (!patch.googleClientId) delete patch.googleClientId;
  return patch;
}

export function encodeConfigCode(payload) {
  let binary = '';
  for (const byte of new TextEncoder().encode(JSON.stringify(payload))) binary += String.fromCharCode(byte);
  return CONFIG_CODE_PREFIX + btoa(binary);
}

// Decodes the Base64 run once and returns the first JSON object it starts with. Text stuck to the
// end of an (unpadded) code decodes to bytes after the object's closing brace, so only the
// positions of '}' need a parse attempt. A cut-off code has no complete object and yields null.
function findConfigObject(run) {
  let base64 = run.replace(/=+$/, '');
  if (base64.length % 4 === 1) base64 = base64.slice(0, -1); // not decodable as a whole
  let bytes;
  try {
    bytes = Uint8Array.from(atob(base64), (c) => c.charCodeAt(0));
  } catch {
    return null;
  }
  const decoder = new TextDecoder('utf-8', { fatal: true });
  for (let end = bytes.indexOf(0x7d); end !== -1; end = bytes.indexOf(0x7d, end + 1)) {
    try {
      const value = JSON.parse(decoder.decode(bytes.subarray(0, end + 1)));
      if (value && typeof value === 'object' && !Array.isArray(value)) return value;
    } catch {
      // not the end of the object
    }
  }
  return null;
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
  // Copied without its prefix: every code encodes a JSON object with string keys, {" = eyJ.
  else if (/^eyJ[A-Za-z0-9+/]*={0,2}$/.test(text)) rest = text;
  else return { ok: false, reason: 'no-code' };
  // Text after the code (a word, now without the space before it) can stick to the run.
  const run = rest.match(/^[A-Za-z0-9+/]*={0,2}/)[0];
  const parsed = findConfigObject(run);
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
  const clientIdPlaceholder = clientIdInput.placeholder;

  function refreshView() {
    // clientIdSource: 'entered' | 'preset' | null (googleClientIdSource()).
    const { settings, driveConnected, driveNeedsReconnect, clientIdSource } = getState();
    // The field shows only the Client ID entered here; a preset shows as placeholder.
    clientIdInput.value = settings.googleClientId || '';
    const presetActive = clientIdSource === 'preset';
    clientIdInput.placeholder = presetActive ? PRESET_CLIENT_ID_PLACEHOLDER : clientIdPlaceholder;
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
    } else if (clientIdSource === 'entered') {
      gdriveDetail.textContent = 'Client-ID gespeichert, aktuell nicht verbunden.';
    } else if (presetActive) {
      gdriveDetail.textContent = PRESET_CLIENT_ID_STATUS;
    } else {
      gdriveDetail.textContent = NO_CLIENT_ID_STATUS;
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
    const code = encodeConfigCode(configCodePayload(settings));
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
    try {
      onUpdateSettings(configImportPatch(result.config));
    } catch {
      configCodeRes.textContent = `✕ ${CONFIG_SAVE_ERROR}`;
      notify(CONFIG_SAVE_ERROR, 'error');
      return;
    }
    refreshView();
    // The next step is the sign-in when a Client ID (entered, imported or preset) is available.
    const { driveConnected, clientIdSource } = getState();
    const message = clientIdSource && !driveConnected
      ? 'Konfig-Code übernommen. Als Nächstes „Mit Google verbinden“, um deine Sammlung zu laden.'
      : 'Konfig-Code übernommen.';
    configCodeRes.textContent = `✓ ${message}`;
    notify(message, 'success');
  });

  setupHelpGuides(getState);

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

  // focusClientId: opened to enter a Client ID (Drive connect without one).
  function open({ focusClientId = false } = {}) {
    geminiTestRes.textContent = '';
    configCodeRes.textContent = '';
    refreshView();
    if (!dialog.open) dialog.showModal();
    if (focusClientId) {
      clientIdInput.focus();
      clientIdInput.scrollIntoView({ block: 'center' });
    }
  }

  return { open, refreshView };
}

// Step-by-step guides behind the "?" buttons (#help-modal, static texts in index.html). Not an
// editor dialog: it never blocks a pull, and opening it sends no request.
function setupHelpGuides(getState) {
  const dialog = document.getElementById('help-modal');
  const presetNote = document.getElementById('help-client-id-preset');
  const presetConnect = document.getElementById('help-client-id-preset-connect');
  const guides = {
    gemini: { button: 'btn-help-gemini', section: 'help-gemini', title: 'help-title-gemini' },
    'client-id': { button: 'btn-help-client-id', section: 'help-client-id', title: 'help-title-client-id' }
  };
  let opener = null;

  // The website a Cloud Console key is restricted to: the origin this app runs on.
  for (const el of dialog.querySelectorAll('.help-origin')) el.textContent = location.origin;

  function show(topic) {
    for (const [name, ids] of Object.entries(guides)) {
      const active = name === topic;
      document.getElementById(ids.section).hidden = !active;
      document.getElementById(ids.title).hidden = !active;
    }
    dialog.setAttribute('aria-labelledby', guides[topic].title);
    const { clientIdSource, driveConnected } = getState();
    presetNote.hidden = !(topic === 'client-id' && clientIdSource === 'preset');
    // While connected the button reads "Neu anmelden": nothing left to tap.
    presetConnect.hidden = Boolean(driveConnected);
    for (const details of dialog.querySelectorAll('details')) details.open = false;
  }

  for (const [topic, ids] of Object.entries(guides)) {
    const button = document.getElementById(ids.button);
    button.addEventListener('click', () => {
      if (dialog.open) return;
      opener = button;
      show(topic);
      dialog.showModal();
      dialog.querySelector('.modal-body').scrollTop = 0; // a closed dialog has no layout to reset
    });
  }

  // Safari does not always return the focus to the opener of a closed dialog.
  dialog.addEventListener('close', () => {
    if (opener?.isConnected) opener.focus();
    opener = null;
  });
}
