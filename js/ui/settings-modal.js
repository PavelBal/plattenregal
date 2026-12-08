import { testGeminiConnection } from '../services/gemini-service.js';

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

  const btnConnect = document.getElementById('btn-gdrive-connect');
  const btnSyncNow = document.getElementById('btn-gdrive-sync-now');
  const btnDisconnect = document.getElementById('btn-gdrive-disconnect');

  function refreshView() {
    const { settings, driveConnected, driveNeedsReconnect } = getState();
    clientIdInput.value = settings.googleClientId || '';
    autoSyncCheck.checked = Boolean(settings.autoSync);
    geminiKeyInput.value = settings.geminiApiKey || '';
    geminiModelInput.value = settings.geminiModel || 'gemini-2.5-flash';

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
      geminiModel: geminiModelInput.value.trim() || 'gemini-2.5-flash'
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
    const payload = {
      googleClientId: settings.googleClientId,
      geminiApiKey: settings.geminiApiKey,
      geminiModel: settings.geminiModel
    };
    const encoded = btoa(unescape(encodeURIComponent(JSON.stringify(payload))));
    try {
      await navigator.clipboard.writeText(`PLATTENREGAL_CFG:${encoded}`);
      notify('Konfig-Code in die Zwischenablage kopiert (enthält deinen API-Key – vertraulich behandeln).', 'success');
    } catch {
      prompt('Konfig-Code manuell kopieren:', `PLATTENREGAL_CFG:${encoded}`);
    }
  });

  document.getElementById('btn-import-config-code').addEventListener('click', () => {
    const raw = prompt('Konfig-Code vom anderen Gerät einfügen:');
    if (!raw) return;
    try {
      const clean = raw.trim().replace(/^PLATTENREGAL_CFG:/, '');
      const parsed = JSON.parse(decodeURIComponent(escape(atob(clean))));
      onUpdateSettings({
        googleClientId: parsed.googleClientId || '',
        geminiApiKey: parsed.geminiApiKey || '',
        geminiModel: parsed.geminiModel || 'gemini-2.5-flash'
      });
      refreshView();
      notify('Geräte-Konfiguration übernommen.', 'success');
    } catch {
      notify('Ungültiger Konfig-Code.', 'error');
    }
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
  // Also asked again by onClearLocal() when the catalog changed while the clear waited for a sync.
  const confirmClear = () =>
    confirm('Lokalen Katalog wirklich vollständig leeren? (Deine Google-Drive-Datei bleibt bis zum nächsten Sync unberührt.)');
  document.getElementById('btn-clear-local').addEventListener('click', () => {
    if (!confirmClear()) return;
    onClearLocal({ confirmAgain: confirmClear });
    dialog.close();
  });

  function open() {
    geminiTestRes.textContent = '';
    refreshView();
    dialog.showModal();
  }

  return { open, refreshView };
}
