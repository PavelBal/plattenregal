# Plattenregal – CD & Vinyl Katalog (PWA)

Eine leichtgewichtige, serverlose **Progressive Web App (PWA)** zum Katalogisieren von Schallplatten, CDs und Kassetten auf Smartphone, Tablet und PC.

- **Foto-Erkennung (Auto-Fill):** Cover, Label oder Barcode fotografieren → Gemini liest Interpret, Album, Format, Jahr, Genre und Label automatisch aus.
- **Cover-Management:** Entweder eigenes komprimiertes Foto nutzen (wird privat in Google Drive unter `/Plattenregal/covers/` gespeichert) oder per Klick ein offizielles Cover (iTunes / Cover Art Archive) übernehmen.
- **Gespeicherte Sortierungen & „Mein Regal“:**
  - **Mein Regal:** Bildet deine exakte physische Fächer- und Reihenfolge ab (Drag & Drop am PC, Pfeil-Buttons & Fach-Dropdown mobil).
  - **Regel-Sortierungen:** Eigene Sortierkriterien (Gruppierung + bis zu 3 Sortierstufen) anlegen, speichern und umschalten.
  - **KI-Sortiervorschläge:** Gruppierungen von Gemini vorschlagen lassen, als Sortierung abspeichern oder direkt in „Mein Regal“ übernehmen.
- **Google-Drive-Datenbank (JSON):** Speichert deine gesamte Datenbank als `catalog.json` (Schema v2) in `/Plattenregal/` auf deinem Google Drive mit Konflikterkennung und Offline-Cache.
- **Zero-Build-Architektur:** Reines HTML, CSS und ES Modules – kein Node.js, kein Build-Step, direkt auf GitHub Pages lauffähig.

---

## Einrichtung (einmalig ca. 10–15 Minuten)

### 1. GitHub Repository & GitHub Pages aktivieren

1. Erstelle auf GitHub ein neues Repository (z. B. `plattenregal`).
2. Lade den gesamten Inhalt dieses Ordners in den `main`-Branch hoch (z. B. via `git push`).
3. Öffne im Repository **Settings → Pages**:
   - **Source:** `Deploy from a branch`
   - **Branch:** `main` / `/ (root)` → **Save**
4. Nach ca. 1–2 Minuten ist deine App erreichbar unter:
   `https://<dein-github-name>.github.io/plattenregal/`

---

### 2. Google Drive Sync einrichten (OAuth 2.0 Client-ID)

Die App nutzt ausschließlich den minimalen Scope `https://www.googleapis.com/auth/drive.file` und sieht damit **nur Dateien, die sie selbst erstellt hat**.

1. Öffne die [Google Cloud Console](https://console.cloud.google.com/) und lege ein neues Projekt an (z. B. `Plattenregal`).
2. Aktiviere unter **APIs & Dienste → Bibliothek** die **Google Drive API**.
3. Konfiguriere unter **APIs & Dienste → OAuth-Zustimmungsbildschirm** (bzw. *Google Auth Platform*):
   - Nutzertyp: **Extern** (Status bleibt auf **Test** – keine Google-Verifizierung nötig!).
   - Füge deine eigene Google-E-Mail-Adresse unter **Testnutzer** hinzu.
   - Scope hinzufügen: `.../auth/drive.file`
4. Erstelle unter **Anmeldedaten → Anmeldedaten erstellen → OAuth-Client-ID**:
   - Anwendungstyp: **Webanwendung**
   - **Autorisierte JavaScript-Ursprünge:** Trage deine GitHub-Pages-Domain ein (ohne Pfad und ohne Slash am Ende!):
     `https://<dein-github-name>.github.io`
     *(Für lokales Testen optional zusätzlich `http://localhost:8000`)*
5. Kopiere die generierte **Client-ID** (`...apps.googleusercontent.com`) und trage sie in der App unter **⚙ Einstellungen → Google OAuth Client-ID** ein.

---

### 3. Gemini API-Key hinterlegen (für Foto-Erkennung & KI-Sortierung)

1. Erstelle in [Google AI Studio](https://aistudio.google.com/apikey) einen kostenlosen **Gemini API-Key**.
2. Trage den Key in der App unter **⚙ Einstellungen → Gemini API-Key** ein.
3. Der Key wird ausschließlich lokal im `localStorage` deines Browsers gespeichert und **niemals** in `catalog.json` auf Google Drive geschrieben.

> **Tipp für Smartphone & Tablet:** Nutze in den Einstellungen **Konfig-Code kopieren** am PC und **Konfig-Code einfügen** auf dem Smartphone/Tablet, um Client-ID und API-Key ohne Abtippen zu übernehmen.

---

### 4. Als App auf Smartphone & Tablet installieren (PWA)

- **Android (Chrome):** App-URL öffnen → Browser-Menü `⋮` → **Zum Startbildschirm hinzufügen / App installieren**.
- **iOS / iPadOS (Safari):** Teilen-Symbol → **Zum Home-Bildschirm**.
- **Desktop (Chrome / Edge):** Installations-Symbol rechts in der Adressleiste anklicken.

---

## Projektstruktur

```text
plattenregal/
├── index.html                      # App-Shell & native Dialog-Modals
├── manifest.webmanifest            # PWA-Manifest
├── sw.js                           # Service Worker (Offline-App-Shell)
├── css/styles.css                  # Responsive Dark/Light-Theme ohne CDN-Zwang
├── icons/                          # SVG + 192px & 512px PNG App-Icons
└── js/
    ├── main.js                     # App-State, Orchestrierung & Sync-Lifecycle
    ├── schema.js                   # Schema v2, Validierung, Migration v1→v2
    ├── core/
    │   └── sorting-engine.js       # Mein Regal, Regel-Sortierungen & KI-Snapshots
    ├── storage/
    │   ├── storage-interface.js    # LocalStorage + Cache-API Cover-Speicher
    │   └── google-drive-adapter.js # GIS OAuth 2.0 + Drive REST API v3 + Konfliktcheck
    ├── services/
    │   ├── gemini-service.js       # Cover-Foto-Erkennung & KI-Sortiervorschläge
    │   ├── cover-service.js        # Bildkomprimierung, iTunes & Cover Art Archive
    │   └── export-service.js       # JSON & Markdown Export/Import
    └── ui/
        ├── catalog-view.js         # Grid/Listen-Ansicht & Sortierungs-Leiste
        ├── media-modal.js          # Hinzufügen/Bearbeiten, Kamera, Cover-Suche
        ├── shelf-editor.js         # „Mein Regal“ Editor (Drag&Drop + Touch)
        ├── sort-manager.js         # Eigene Sortierungen & KI-Sortier-Assistent
        └── settings-modal.js       # Drive-Setup, Gemini-Key, Export/Import
```

## Lokal testen

Da die App ES Modules nutzt, starte im Ordner einen einfachen lokalen Webserver (nicht direkt als `file://` öffnen):

```bash
python3 -m http.server 8000
```

Danach im Browser `http://localhost:8000` öffnen.
