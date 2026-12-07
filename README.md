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

Die App ruft die Gemini API direkt aus dem Browser auf. Der Key steckt dabei im Header `x-goog-api-key` (nicht in der URL), liegt aber trotzdem auf deinem Gerät. Schränke ihn deshalb so weit wie möglich ein.

#### Welcher Key-Typ?

Nutze einen **Standard-API-Key aus der Google Cloud Console**, nicht einen Key aus Google AI Studio:

- Seit dem 28. Mai 2026 legt Google AI Studio neue Keys automatisch als *Autorisierungs-Keys* an, die an ein Dienstkonto gebunden sind. Für solche Keys gibt es als Anwendungseinschränkung nur **IP-Adressen** – für eine PWA auf dem Smartphone mit wechselnden IP-Adressen ist das nutzlos.
- Ein Standard-Key lässt sich dagegen auf **Websites** einschränken.
- Die Gemini API lehnt Anfragen mit **uneingeschränkten** Standard-Keys ab. Die Einschränkungen unten sind also ohnehin Pflicht.

#### Key erstellen

1. Öffne die [Google Cloud Console](https://console.cloud.google.com/) und wähle **dasselbe Projekt wie für die OAuth-Client-ID** (Abschnitt 2).
2. Aktiviere unter **APIs & Dienste → Bibliothek** die **Generative Language API**.
3. Gehe zu **APIs & Dienste → Anmeldedaten → Anmeldedaten erstellen → API-Schlüssel**.
   Aktiviere dabei **nicht** die Option, API-Aufrufe über ein Dienstkonto zu authentifizieren (engl. *Authenticate API calls through a service account*) – sonst entsteht wieder ein Autorisierungs-Key.
4. **API-Einschränkungen:** **Schlüssel einschränken** → nur **Generative Language API** auswählen.
5. **Anwendungseinschränkungen:** **Websites** wählen und diese Einträge hinzufügen:
   - `https://<dein-github-name>.github.io`
   - `https://<dein-github-name>.github.io/*`
   - optional für lokales Testen: `http://localhost:8000/*`
6. Speichern und den Key kopieren.

> **Warum nicht `https://<dein-github-name>.github.io/plattenregal/*`?** Die App liegt auf `github.io`, die Gemini API auf `googleapis.com` – die Anfrage ist also ursprungsübergreifend. Bei der Standard-Referrer-Policy der Browser (`strict-origin-when-cross-origin`) wird dann als `Referer` nur der Ursprung gesendet (`https://<dein-github-name>.github.io/`), ohne den Pfad `/plattenregal/`. Ein Muster mit Pfad würde deshalb nie passen.

#### Key in der App eintragen

1. Trage den Key in der App unter **⚙ Einstellungen → Gemini API-Key** ein.
2. Der Key wird ausschließlich lokal im `localStorage` deines Browsers gespeichert und **niemals** in `catalog.json` auf Google Drive geschrieben.

#### Einschränkungen prüfen

1. Warte nach dem Speichern einige Minuten, bis die Einschränkungen greifen.
2. In der Cloud Console unter **Anmeldedaten** darf beim Key **keine Dienstkonto-ID** angezeigt werden – sonst ist es ein Autorisierungs-Key.
3. In der App (geöffnet unter `https://<dein-github-name>.github.io/plattenregal/`): **⚙ Einstellungen → KI-Verbindung testen** muss erfolgreich sein.
4. Dieselbe Anfrage ohne `Referer`, z. B. per `curl`, muss mit **HTTP 403** abgelehnt werden:

   ```bash
   curl -i https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent \
     -H "Content-Type: application/json" \
     -H "x-goog-api-key: DEIN_API_KEY" \
     -d '{"contents":[{"parts":[{"text":"Hallo"}]}]}'
   ```

   Kommt stattdessen eine normale Antwort (HTTP 200), ist die Website-Einschränkung nicht aktiv.

#### Grenzen dieses Schutzes

- Die Website-Einschränkung gilt für **jede Seite** unter `https://<dein-github-name>.github.io` – also auch für deine anderen GitHub-Pages-Projekte.
- Außerhalb eines Browsers lässt sich der `Referer` beliebig fälschen. Wer deinen Key kennt, kann ihn mit gefälschtem `Referer` weiterhin für die Gemini API nutzen.
- Die Einschränkungen begrenzen also nur den Schaden, sie machen den Key nicht geheim. Google rät grundsätzlich davon ab, API-Keys in Web-Apps im Browser zu verwenden; für eine rein private App ohne eigenen Server ist das hier ein bewusster Kompromiss.
- Lege deshalb zusätzlich in der Cloud Console ein **Kontingent (Quota)** für die Generative Language API und/oder ein **Budget mit Benachrichtigung** fest.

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
