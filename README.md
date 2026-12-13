# Plattenregal – CD & Vinyl Katalog (PWA)

Eine leichtgewichtige, serverlose **Progressive Web App (PWA)** zum Katalogisieren von Schallplatten, CDs und Kassetten auf Smartphone, Tablet und PC.

- **Foto-Erkennung (Auto-Fill):** Cover, Label oder Barcode fotografieren → Gemini liest Interpret, Album, Format, Jahr, Genre und Label automatisch aus.
- **Cover-Management:** Entweder eigenes komprimiertes Foto nutzen (wird privat in Google Drive unter `/Plattenregal/covers/` gespeichert) oder per Klick ein offizielles Cover (iTunes / Cover Art Archive) übernehmen. Ersetzt oder entfernt ein anderes Gerät ein eigenes Foto, übernimmt dieses Gerät das beim nächsten Abgleich; bis das neue Foto geladen ist, bleibt das alte sichtbar. „Drive-Version übernehmen“ verwirft mit den übrigen Änderungen dieses Geräts auch dessen noch nicht hochgeladene Fotos.
- **Gespeicherte Sortierungen & „Mein Regal“:**
  - **Mein Regal:** Bildet deine exakte physische Fächer- und Reihenfolge ab (Drag & Drop am PC, Pfeil-Buttons & Fach-Dropdown mobil).
  - **Regel-Sortierungen:** Eigene Sortierkriterien (Gruppierung + bis zu 3 Sortierstufen) anlegen, speichern und umschalten.
  - **KI-Sortiervorschläge:** Gruppierungen von Gemini vorschlagen lassen, als Sortierung abspeichern oder direkt in „Mein Regal“ übernehmen.
  - Die aktive Sortierung gilt pro Gerät und wird nicht mit Google Drive synchronisiert.
- **Google-Drive-Datenbank (JSON):** Speichert deine gesamte Datenbank als `catalog.json` (Schema v4) in `/Plattenregal/` auf deinem Google Drive mit Offline-Cache. Ist „Änderungen automatisch mit Google Drive synchronisieren“ an und die Google-Sitzung gültig, gleicht die App beim Start und bei der Rückkehr in die App (höchstens einmal pro Minute) automatisch ab: Änderungen eines anderen Geräts werden übernommen, eigene hochgeladen. Sie fragt nach, wenn beide Seiten geändert wurden, wenn der lokale Katalog geleert wurde, während auf Google Drive noch Medien liegen, und beim ersten Abgleich eines Geräts, wenn sich die Kataloge unterscheiden. Ist die Google-Sitzung abgelaufen (nach etwa einer Stunde), verbindet sich die App beim Öffnen oder bei der Rückkehr in die App selbst neu, auch wenn die automatische Synchronisierung aus ist: Sie lädt kurz eine Google-Seite und kommt ohne Tippen zurück (höchstens einmal pro Öffnen, frühestens nach fünf Minuten wieder). Das klappt, sobald du dich auf dem Gerät einmal von Hand verbunden hast; geht es nicht, zeigt das Badge wie bisher „Neu verbinden“. Suchtext und Filter sind danach zurückgesetzt.
- **Sprache:** Die App gibt es auf Deutsch und Englisch. Solange du nichts auswählst, entscheidet die Browsersprache (Englisch nur bei englischem Browser, sonst Deutsch); umschalten lässt sie sich jederzeit pro Gerät in den Einstellungen unter „Sprache / Language“.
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
   - **Autorisierte Weiterleitungs-URIs:** Trage die Adresse der App ein, genau so, mit Pfad und mit Slash am Ende:
     `https://<dein-github-name>.github.io/plattenregal/`
     (heißt dein Repository anders, steht dessen Name statt `plattenregal`; die genaue Adresse zeigt die App unter ⚙ Einstellungen → „?“ neben der Client-ID)
     *(Für lokales Testen optional zusätzlich `http://localhost:8000/`)*
     Diese Adresse braucht das automatische Neu-Verbinden der App. Fehlt sie oder weicht sie ab, bleibt die App beim automatischen Neu-Verbinden auf einer Google-Fehlerseite stehen. Trage die Adresse dann nach, schließe die Fehlerseite, öffne die App erneut und tippe auf **Neu verbinden**. Ist das schon zweimal passiert, tippe stattdessen in den Einstellungen auf **Trennen** und verbinde neu; sonst bleibt das automatische Neu-Verbinden auf diesem Gerät aus.
5. Kopiere die generierte **Client-ID** (`...apps.googleusercontent.com`) und trage sie in der App unter **⚙ Einstellungen → Google OAuth Client-ID** ein.
6. Auf einem weiteren Gerät braucht die App zuerst die Client-ID: eintippen oder per **Konfig-Code einfügen** übernehmen (siehe Tipp in Abschnitt 3; mit einer voreingestellten Client-ID entfällt dieser Schritt). Danach tippst du auf der Startseite mit leerem Katalog auf **Mit Google Drive verbinden**: Nach der Anmeldung lädt die App die vorhandene `catalog.json`. Lade vorher nicht die Demo-Sammlung, sonst fragt die App beim ersten Abgleich nach, welche Version gelten soll.

> **Für Maintainer: voreingestellte Client-ID.** In `js/storage/storage-interface.js` kann `DEFAULT_GOOGLE_CLIENT_ID` eine öffentliche OAuth-Web-Client-ID enthalten (in diesem Repository ist die Client-ID des Projekts für `https://pavelbal.github.io` voreingestellt; für einen Fork `''` oder die eigene eintragen). Dann klappt die Anmeldung ohne eigene Eingabe; eine in den Einstellungen eingetragene Client-ID hat Vorrang. Die Voreinstellung wird nie in den Einstellungen gespeichert, exportiert oder in den Konfig-Code übernommen. Ins Repository gehört nur die Client-ID: **kein Gemini-API-Key** (auch kein anderer API-Key), kein Client-Secret und kein Token.
> - **Dasselbe Cloud-Projekt** wie die Client-ID, die deine bestehenden Geräte nutzen: `drive.file` gibt nur Zugriff auf Dateien, die über dieses Projekt angelegt wurden. Eine Client-ID aus einem anderen Projekt findet die vorhandene `catalog.json` nicht.
> - **Autorisierte JavaScript-Ursprünge** des OAuth-Clients: die GitHub-Pages-Domain (z. B. `https://<dein-github-name>.github.io`). Auf anderen Domains (Forks, lokales Testen ohne Eintrag) lehnt Google die Anmeldung ab; dort trägt man eine eigene Client-ID ein.
> - **Autorisierte Weiterleitungs-URIs** des OAuth-Clients: die App-Adresse `https://<dein-github-name>.github.io/plattenregal/` (mit Pfad und Slash am Ende), sonst scheitert das automatische Neu-Verbinden mit einer Google-Fehlerseite. Trage sie ein, bevor eine App-Version mit dieser Funktion live geht. Nach zwei Versuchen ohne Rückkehr in Folge (dazu zählt auch, wenn die App nach einer Minute vergeblichen Wartens aufgibt) bleibt das automatische Neu-Verbinden auf dem Gerät aus, bis man **Trennen** tippt und neu verbindet (oder mit einer anderen Client-ID neu verbindet).
> - **Wer sich anmelden darf:** Im Status **Test** nur die eingetragenen **Testnutzer**. Sollen andere Google-Konten die App nutzen, trage sie als Testnutzer ein oder stelle den OAuth-Zustimmungsbildschirm auf **In Produktion**; da `drive.file` ein nicht sensibler Scope ist, verlangt Google dafür keine Prüfung des Scopes.

---

### 3. Gemini API-Key hinterlegen (für Foto-Erkennung & KI-Sortierung)

Die App ruft die Gemini API direkt aus dem Browser auf und sendet den Key im Header `x-goog-api-key`, nicht in der URL. Der Key liegt trotzdem auf deinem Gerät – schränke ihn deshalb so weit wie möglich ein.

**Welcher Key?** Nutze einen **Standard-API-Key aus der Google Cloud Console**. Neue Keys aus Google AI Studio sind seit dem 28. Mai 2026 an ein Dienstkonto gebundene *Autorisierungs-Keys*, die sich nur auf IP-Adressen einschränken lassen – für eine PWA auf dem Smartphone nutzlos. Uneingeschränkte Standard-Keys lehnt die Gemini API ab; mindestens die API-Einschränkung ist also nötig, die Website-Einschränkung empfehlen wir zusätzlich (Stand: Dezember 2026, siehe [Gemini-API-Doku](https://ai.google.dev/gemini-api/docs/api-key)). Einen schon in AI Studio erstellten Key kannst du in der Cloud Console unter **Anmeldedaten** prüfen: Steht dort ein Dienstkonto, lässt er sich nur per IP einschränken – erstelle dann einen neuen Standard-Key.

#### Key erstellen und eintragen

1. Öffne die [Google Cloud Console](https://console.cloud.google.com/) im **selben Projekt wie die OAuth-Client-ID** (Abschnitt 2) und aktiviere unter **APIs & Dienste → Bibliothek** die **Generative Language API**.
   Für die kostenlose Stufe verlangt Google bei Projekten, die nicht in AI Studio angelegt wurden, eine [Projekt-Verifizierung](https://aistudio.google.com/docs/verification); ohne sie scheitert der Verbindungstest mit HTTP 403 `FREE_TIER_VERIFICATION_REQUIRED`. Die Verifizierung gilt pro Projekt (ein neuer Key im selben Projekt hilft nicht) und läuft über einen QR-Code, den du mit einem Android-Smartphone oder iPhone scannst – am Desktop lässt sie sich nicht abschließen. Alternativ richtest du die Abrechnung für die kostenpflichtige Stufe ein.
2. **APIs & Dienste → Anmeldedaten → Anmeldedaten erstellen → API-Schlüssel**. Die Option, API-Aufrufe über ein Dienstkonto zu authentifizieren (engl. *Authenticate API calls through a service account*), **nicht** aktivieren.
3. **API-Einschränkungen:** **Schlüssel einschränken** → nur **Generative Language API**.
4. **Anwendungseinschränkungen:** **Websites** mit den Einträgen `https://<dein-github-name>.github.io` und `https://<dein-github-name>.github.io/*`. Ein Muster mit Pfad wie `…github.io/plattenregal/*` passt nicht, weil Browser bei Anfragen an eine andere Domain als `Referer` nur den Ursprung ohne Pfad senden.
5. Für lokales Testen (`http://localhost:8000`) lieber einen zweiten Key mit eigener Website-Einschränkung anlegen, statt den Key für GitHub Pages zu erweitern.
6. Key in der App unter **⚙ Einstellungen → Gemini API-Key** eintragen. Er wird ausschließlich lokal im `localStorage` deines Browsers gespeichert und **niemals** in `catalog.json` auf Google Drive geschrieben.

> **Tipp für Smartphone & Tablet:** Nutze in den Einstellungen **Konfig-Code kopieren** am PC und **Konfig-Code einfügen** auf dem Smartphone/Tablet, um Client-ID und API-Key ohne Abtippen zu übernehmen. Der Konfig-Code enthält den Key, der auf dem Quellgerät eingetragen ist – übertrage also den auf GitHub Pages eingeschränkten Key (nicht einen Key nur für lokales Testen) oder ersetze den Key nach dem Import auf dem Zielgerät. Leerzeichen, Zeilenumbrüche und Text rund um den Code, die beim Übertragen hineingeraten, stören nicht; das Ergebnis steht unter den beiden Knöpfen. Der Konfig-Code verbindet Google Drive nicht: Tippe danach auf dem neuen Gerät auf **Mit Google verbinden** und melde dich mit demselben Google-Konto an.

#### Einschränkungen prüfen

1. Nach dem Speichern der Einschränkungen in der Cloud Console kann es einige Minuten dauern, bis sie greifen.
2. In der App unter `https://<dein-github-name>.github.io/plattenregal/`: **⚙ Einstellungen → KI-Verbindung testen** muss erfolgreich sein.
3. Im Terminal (macOS/Linux) muss dieselbe Anfrage ohne `Referer` mit **HTTP 403** scheitern, und die Fehlermeldung muss den blockierten Referer nennen. Ein anderer 403-Fehler (z. B. API nicht aktiviert) bedeutet etwas anderes; HTTP 200 heißt, die Website-Einschränkung greift nicht.

   ```bash
   read -rs GEMINI_KEY   # Key einfügen (bleibt unsichtbar), Enter
   printf 'header = "x-goog-api-key: %s"\n' "$GEMINI_KEY" | curl --config - -i \
     https://generativelanguage.googleapis.com/v1beta/models/gemini-3.5-flash-lite:generateContent \
     -H "Content-Type: application/json" -d '{"contents":[{"parts":[{"text":"Hallo"}]}]}'
   ```

   Der Key geht dabei per Standardeingabe an `curl` und taucht nicht in der Prozessliste auf (`printf` ist in die Shell eingebaut).

#### Grenzen dieses Schutzes

- Die Website-Einschränkung gilt für **jede Seite** unter `https://<dein-github-name>.github.io`, also auch für deine anderen GitHub-Pages-Projekte.
- Außerhalb eines Browsers lässt sich der `Referer` fälschen: Wer deinen Key kennt, kann ihn weiter nutzen. Die Einschränkungen begrenzen nur den Schaden; Google rät generell von API-Keys im Browser ab, für eine private App ohne eigenen Server ist das ein bewusster Kompromiss.
- Google hat angekündigt, die Gemini API von Standard-Keys auf Autorisierungs-Keys umzustellen (ohne Datum). Diese Einrichtung muss dann eventuell angepasst werden.
- Kosten begrenzen: Ein **Kontingent (Quota)** für die Generative Language API deckelt die Nutzung. Ein **Budget** benachrichtigt nur und stoppt keine Kosten. Ohne verknüpftes Rechnungskonto bleibt das Projekt in der kostenlosen Stufe.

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
    ├── schema.js                   # Schema v4, Validierung, Migration v1→…→v4
    ├── core/
    │   ├── sorting-engine.js       # Mein Regal, Regel-Sortierungen & KI-Snapshots
    │   ├── sync-decision.js        # Drive-Abgleich: Pull, Push oder Konflikt seit dem letzten Sync
    │   └── drive-redirect.js       # Automatisches Neu-Verbinden per OAuth-Weiterleitung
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
