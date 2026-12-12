// German UI strings (issue #24): flat dotted keys, read through t() / tHtml() (js/i18n/i18n.js)
// and the data-i18n* attributes in index.html, whose inline German text must equal these values
// (tests/i18n-guard.test.mjs). Values with markup have keys ending in .html. A value may be
// plural forms { one, other } picked by the count. js/i18n/en.js has the same keys in the same
// order (tests/i18n-parity.test.mjs).
export default {
  // --- App ---
  'app.title': 'Plattenregal – CD & Vinyl Katalog',
  'app.description': 'Persönlicher Musik-Katalog für CDs und Schallplatten mit Foto-Erkennung, KI-Sortierung und Google-Drive-Sync.',

  // --- Header ---
  'header.stats': {
    one: '{count} Medium ({vinyl} Vinyl · {cd} CD)',
    other: '{count} Medien ({vinyl} Vinyl · {cd} CD)'
  },
  'header.addMedia': 'Medium',
  'header.settingsTitle': 'Einstellungen & Google Drive',
  'header.settings': 'Einstellungen',

  // --- Sync badge ---
  'sync.badgeTitle': 'Synchronisierungsstatus',
  'sync.local': 'Lokal',
  'sync.driveActive': 'Drive aktiv',
  'sync.driveDisconnected': 'Drive getrennt',
  'sync.reconnect': 'Neu verbinden',
  // Shown while the app checks that Google answers, right before the automatic reconnect leaves the app
  'sync.connecting': 'Verbinde…',
  'sync.checking': 'Prüfe Drive…',
  'sync.syncing': 'Synchronisiere…',
  'sync.synced': 'Synchronisiert',
  'sync.conflict': 'Abgleich nötig',
  'sync.offline': 'Offline',
  'sync.error': 'Sync-Fehler',
  // {items}: "3 Medien"
  'sync.toast.pulled': 'Katalog von Google Drive aktualisiert ({items}).',
  'sync.toast.created': 'Ordner /Plattenregal/catalog.json auf Google Drive angelegt.',
  'sync.toast.pushed': 'Katalog auf Google Drive gespeichert.',
  'sync.toast.upToDate': 'Bereits auf dem neuesten Stand.',
  'sync.toast.remoteTaken': 'Google-Drive-Version übernommen.',
  'sync.toast.disconnected': 'Google-Drive-Verbindung getrennt.',
  'sync.toast.sessionExpired': 'Google-Sitzung abgelaufen. Bitte kurz neu verbinden.',
  'sync.toast.offline': 'Keine Verbindung zu Google Drive.',
  'sync.toast.notConnected': 'Bitte zuerst mit Google Drive verbinden.',
  'sync.toast.needClientId': 'Für Google Drive zuerst eine OAuth Client-ID eintragen oder einen Konfig-Code einfügen.',
  'sync.error.catalogNotSaved': 'Katalog konnte auf diesem Gerät nicht gespeichert werden.',

  // --- Google Drive and sign-in errors ---
  'drive.error.conflict': 'Die Datenbank auf Google Drive wurde zwischenzeitlich von einem anderen Gerät geändert.',
  'drive.error.noClientId': 'Bitte zuerst eine Google OAuth Client-ID in den Einstellungen eintragen.',
  'drive.error.gisMissing': 'Google Identity Services Script konnte nicht geladen werden (Offline oder Adblocker?).',
  'drive.error.signInFailed': 'Google-Anmeldung fehlgeschlagen: {error}',
  'drive.error.signInCancelled': 'Google-Anmeldung abgebrochen oder blockiert ({type}).',
  'drive.error.unknownType': 'unbekannt',
  'drive.error.api': 'Google Drive API Fehler ({status}): {details}',
  'drive.error.timeout': 'Google Drive antwortet nicht (Zeitüberschreitung).',
  'drive.error.aborted': 'Google-Drive-Anfrage abgebrochen.',
  'drive.error.coverNotImage': 'Das Cover von Google Drive ist kein lesbares Bild.',

  // --- Sortings bar ---
  'toolbar.label': 'Sortierungen',
  'toolbar.editShelf': 'Regal bearbeiten',
  'toolbar.addSorting': '+ Sortierung',
  'toolbar.aiSorting': '✦ KI-Sortierung',

  // --- Search and filters ---
  'filter.label': 'Suche und Filter',
  'filter.searchPlaceholder': 'Suche nach Interpret, Album, Genre, Label, Notizen…',
  'filter.all': 'Alle',
  'filter.genreLabel': 'Nach Genre filtern',
  'filter.allGenres': 'Alle Genres',

  // --- Formats (labels of the stored values Vinyl, CD, Kassette, Sonstiges) ---
  'format.vinyl': 'Vinyl',
  'format.cd': 'CD',
  'format.cassette': 'Kassette',
  'format.other': 'Sonstiges',

  // --- Sort fields ---
  'sortField.artist': 'Interpret',
  'sortField.title': 'Albumtitel',
  'sortField.year': 'Erscheinungsjahr',
  'sortField.genre': 'Genre',
  'sortField.format': 'Format',
  'sortField.addedAt': 'Hinzugefügt am',
  'sortField.rating': 'Bewertung',

  // --- Builtin sortings (stored German canonical names in getDefaultSortings(), shown in the app language) ---
  'sorting.shelf.name': 'Mein Regal',
  'sorting.shelf.description': 'Physische Anordnung genau wie in deinem Regal',
  'sorting.artist.name': 'Interpret A–Z',
  'sorting.artist.description': 'Alphabetisch nach Interpret, dann Erscheinungsjahr',
  'sorting.genreYear.name': 'Genre & Jahr',
  'sorting.genreYear.description': 'Gruppiert nach Genre, innerhalb chronologisch',
  'sorting.recent.name': 'Neuzugänge',
  'sorting.recent.description': 'Zuletzt hinzugefügte Medien zuerst',
  // {criteria}: "Interpret (↑) → Erscheinungsjahr (↑)" (generated when shown, never stored)
  'sorting.rules.description': 'Sortiert nach {criteria}',

  // --- Catalog groups ---
  'count.media': { one: '{count} Medium', other: '{count} Medien' },
  'group.decade': '{decade}er',
  'group.noYear': 'Ohne Jahr',
  'group.rating': '{stars} ({rating}/5)',
  'group.unrated': 'Unbewertet',
  'shelf.unplaced.title': 'Noch nicht im Regal einsortiert',
  'shelf.unplaced.subtitle': 'Über „Regal bearbeiten“ einem Fach zuweisen',
  'ai.unplaced.title': 'Neu hinzugefügt (nicht in dieser KI-Sortierung)',
  'ai.unplaced.subtitle': 'Nach dem Erstellen dieser Sortierung hinzugefügt',
  // Shelf sections created from a sorting (stored as created)
  'shelf.firstSection': 'Fach 1',
  'shelf.firstSectionOf': 'Fach 1 – {name}',

  // --- Content the app creates (stored in the language it was created in) ---
  // Shelf sections of a new or emptied catalog
  'catalog.section.vinyl': 'Fach 1 – Vinyl',
  'catalog.section.cds': 'Fach 2 – CDs',
  // Demo collection
  'demo.section.vinyl': 'Fach 1 – Vinyl (Wohnzimmer links)',
  'demo.section.cds': 'Fach 2 – CDs (Sideboard)',
  'demo.genre.neoclassical': 'Neoklassik / Ambient',
  'demo.notes.butterfly': '2LP Gatefold Pressung',
  'demo.notes.toxicity': 'Erstauflage Jewelcase',
  'demo.notes.remember': '180g Pressung, extrem sauberer Klang',
  'demo.notes.mare': '2LP inkl. Artwork-Beilage',
  'demo.notes.ram': 'Digipak mit Booklet',
  'demo.tag.favorite': 'Favorit',
  'demo.tag.evening': 'Abend',
  'demo.tag.classic': 'Klassiker',
  'demo.tag.energy': 'Energie',
  'demo.tag.relaxation': 'Entspannung',
  'demo.tag.focus': 'Fokus',
  'demo.tag.atmosphere': 'Atmosphäre',

  // --- Markdown export ---
  'export.markdown.heading': 'Plattenregal – Musiksammlung',
  'export.markdown.date': 'Stand',
  'export.markdown.total': 'Medien gesamt',
  'export.markdown.sorting': 'Aktive Sortierung',
  'export.markdown.tableHeader': '| # | Interpret | Album | Format | Jahr | Genre | Zustand | Notizen |',

  // --- View toggle ---
  'view.label': 'Ansicht wechseln',
  'view.grid': 'Kachelansicht',
  'view.list': 'Listenansicht',

  // --- Shared ---
  'common.close': 'Schließen',
  'common.cancel': 'Abbrechen',
  'common.save': 'Speichern',
  'common.loadDemo': 'Demo-Sammlung laden',
  'common.needGeminiKey': 'Bitte zuerst deinen Gemini API-Key in den Einstellungen hinterlegen.',

  // --- Empty states ---
  'empty.title': 'Dein Plattenregal ist noch leer',
  'empty.intro': 'Starte lokal mit deinem ersten Medium oder hole deine bestehende Sammlung von Google Drive.',
  'empty.startLocal': 'Lokal starten (+ Medium)',
  'empty.connectDrive': 'Mit Google Drive verbinden',
  'empty.driveHint': 'Schon eine Sammlung auf Google Drive? Dann zuerst verbinden, nicht die Demo laden.',
  // {link}: the button to the settings (label 'header.settings')
  'empty.settingsLine': 'Gemini-API-Key oder Konfig-Code: in den {link}.',
  'empty.noHits': 'Keine Treffer für deine Filter',
  'empty.noHitsHint': 'Passe Suchbegriff, Format oder Genre an.',
  'catalog.sectionEmpty': 'Dieses Fach ist aktuell leer.',

  // --- Media editor ---
  'media.titleNew': 'Neues Medium hinzufügen',
  'media.noCover': 'Kein Cover',
  'media.takePhoto': '📷 Foto aufnehmen / wählen',
  'media.aiAnalyze': '✦ Mit KI aus Foto erkennen',
  'media.searchCover': '🔎 Offizielles Cover suchen',
  'media.removeCover': 'Cover entfernen',
  'media.artist': 'Interpret *',
  'media.artistPlaceholder': 'z. B. Kendrick Lamar',
  'media.title': 'Albumtitel *',
  'media.titlePlaceholder': 'z. B. To Pimp a Butterfly',
  'media.format': 'Format',
  'media.year': 'Jahr',
  'media.rating': 'Bewertung',
  'media.ratingNone': 'Keine',
  'media.genre': 'Hauptgenre',
  'media.genrePlaceholder': 'z. B. Hip-Hop, Jazz, Electronic',
  // Stored as the genre of an item saved without one (in the language of that moment)
  'media.genreEmpty': 'Sonstiges',
  'media.subgenres': 'Subgenres (kommagetrennt)',
  'media.subgenresPlaceholder': 'z. B. Jazz Rap, Conscious',
  'media.label': 'Plattenlabel',
  'media.labelPlaceholder': 'z. B. Columbia',
  'media.catalogNumber': 'Katalognummer',
  'media.catalogNumberPlaceholder': 'z. B. MOVLP123',
  'media.condition': 'Zustand',
  'media.conditionNone': '– Keine Angabe –',
  'media.shelfSection': 'Regalfach („Mein Regal“)',
  'media.tags': 'Tags (kommagetrennt)',
  'media.tagsPlaceholder': 'z. B. Favorit, Abend, 180g',
  'media.notes': 'Notizen',
  'media.notesPlaceholder': 'Pressung, Besonderheiten, Erinnerungen…',
  'media.titleEdit': 'Medium bearbeiten',
  'media.coverPreview': 'Cover-Vorschau',
  'media.notInShelf': '– Nicht im Regal einsortiert –',
  'media.status.compressing': 'Bild wird komprimiert…',
  'media.status.photoReady': 'Foto bereit ({size} KB). Jetzt KI-Erkennung starten oder manuell ausfüllen.',
  'media.status.analyzing': 'Analysiere Cover mit Gemini…',
  // {confidence}: one of media.confidence.*
  'media.status.recognized': 'Erkannt (Sicherheit: {confidence}). Du kannst dein Foto behalten oder unten ein offizielles Cover wählen.',
  'media.confidence.high': 'hoch',
  'media.confidence.medium': 'mittel',
  'media.confidence.low': 'niedrig',
  'media.recognizedToast': 'Metadaten per Foto erkannt.',
  'media.status.searchingCovers': 'Suche offizielle Cover…',
  'media.status.noCovers': 'Keine Cover gefunden.',
  'media.status.officialChosen': 'Offizielles Cover ({source}) übernommen.',
  'media.error.photoUnusable': 'Foto konnte nicht verarbeitet werden. Bitte ein anderes Bild wählen.',
  'media.error.searchNeedsText': 'Bitte zuerst Interpret oder Albumtitel eingeben.',
  'media.confirmDelete': 'Dieses Medium wirklich aus dem Katalog löschen?',
  'media.added': 'Medium hinzugefügt.',
  'media.saved': 'Änderungen gespeichert.',
  'media.deleted': 'Medium gelöscht.',
  'media.sessionOnlyPhoto': 'Foto ist nur für diese Sitzung gespeichert und noch nicht auf Google Drive – vor dem Neuladen online synchronisieren.',
  'cover.error.unreadable': 'Bild konnte nicht gelesen werden.',
  'cover.error.invalidFormat': 'Ungültiges Bildformat.',
  'media.delete': 'Löschen',

  // --- Shelf editor ---
  'shelf.title': 'Mein Regal bearbeiten',
  'shelf.newSectionPlaceholder': 'Neues Fach (z. B. Fach 3 – Jazz & Soul)',
  'shelf.addSection': '+ Fach anlegen',
  'shelf.adoptLabel': 'Sortierung ins Regal übernehmen',
  'shelf.adopt': 'Ins Regal übernehmen',
  'shelf.hint': 'Ziehe Medien per Drag & Drop an die gewünschte Position oder nutze auf Smartphone/Tablet die Pfeile und das Fach-Menü.',
  'shelf.done': 'Fertig',
  'shelf.editor.itemUp': 'Nach oben',
  'shelf.editor.itemDown': 'Nach unten',
  'shelf.editor.moveItem': 'In anderes Fach verschieben',
  'shelf.editor.removeItem': 'Aus Regal entfernen',
  'shelf.editor.sectionName': 'Fachname',
  'shelf.editor.sectionUp': 'Fach nach oben',
  'shelf.editor.sectionDown': 'Fach nach unten',
  'shelf.editor.sectionDelete': 'Fach löschen',
  'shelf.editor.sectionEmpty': 'Leer – Medium hierher ziehen oder über ein anderes Fach zuweisen.',
  'shelf.editor.unplaced': 'Noch nicht im Regal einsortiert ({count})',
  'shelf.editor.assign': 'Fach zuweisen…',
  'shelf.editor.confirmDelete': 'Fach löschen? Die enthaltenen Medien bleiben im Katalog und werden als „nicht einsortiert“ markiert.',
  'shelf.editor.confirmAdopt': 'Die aktuelle Regal-Anordnung durch „{name}“ ersetzen?',
  'shelf.editor.adopted': 'Sortierung „{name}“ in „Mein Regal“ übernommen.',

  // --- Sortings manager ---
  'sortManager.title': 'Sortierungen verwalten',
  'sortManager.newHeading': 'Neue Regel-Sortierung erstellen',
  'sortManager.name': 'Name *',
  'sortManager.namePlaceholder': 'z. B. Chronologisch nach Format',
  'sortManager.groupBy': 'Gruppierung',
  'sortManager.criterion1': '1. Sortieren nach',
  'sortManager.ascLong': 'Aufsteigend (A–Z / Alt→Neu)',
  'sortManager.descLong': 'Absteigend (Z–A / Neu→Alt)',
  'sortManager.criterion2': '2. Dann nach (optional)',
  'sortManager.asc': 'Aufsteigend',
  'sortManager.desc': 'Absteigend',
  'sortManager.criterion3': '3. Dann nach (optional)',
  'sortManager.save': 'Sortierung speichern',
  'sortManager.cancelEdit': 'Bearbeitung abbrechen',
  'sortManager.savedHeading': 'Gespeicherte eigene & KI-Sortierungen',
  'sortManager.fieldNone': '– Keine –',
  'sortManager.noneSaved': 'Noch keine eigenen oder KI-Sortierungen gespeichert.',
  'sortManager.typeAi': '✦ KI-Sortierung',
  'sortManager.typeRules': 'Regel-Sortierung',
  'sortManager.activate': 'Aktivieren',
  'sortManager.edit': 'Bearbeiten',
  'sortManager.editHeading': 'Sortierung „{name}“ bearbeiten',
  'sortManager.confirmDelete': 'Diese gespeicherte Sortierung löschen?',
  'sortManager.saved': 'Sortierung „{name}“ gespeichert.',

  // --- Groupings ---
  'groupBy.none': 'Keine Gruppierung',
  'groupBy.genre': 'Nach Genre',
  'groupBy.format': 'Nach Format (Vinyl/CD)',
  'groupBy.decade': 'Nach Jahrzehnt',
  'groupBy.artistLetter': 'Nach Anfangsbuchstabe',
  'groupBy.rating': 'Nach Bewertung',

  // --- AI sorting ---
  'ai.title': '✦ KI-Sortiervorschlag',
  'ai.intro': 'Lass Gemini eine neue Gruppierung für deine Sammlung vorschlagen. Du kannst den Vorschlag als eigene Sortierung abspeichern oder direkt in „Mein Regal“ übernehmen.',
  'ai.preset.moodPrompt': 'Gruppiere nach Stimmung und Tageszeit (z. B. Fokus, entspannter Abend, Energie)',
  'ai.preset.mood': 'Stimmung & Tageszeit',
  'ai.preset.shelvesPrompt': 'Strukturiere die Sammlung für 4 physische Regalfächer nach klanglicher Verwandtschaft',
  'ai.preset.shelves': '4 Regalfächer (Klangwelt)',
  'ai.preset.vinylCdPrompt': 'Trenne Vinyl und CDs und gruppiere innerhalb sinnvoll nach Stilrichtungen und Epochen',
  'ai.preset.vinylCd': 'Vinyl/CD + Epochen',
  'ai.preset.historyPrompt': 'Erstelle eine musikgeschichtliche Reise von ältesten Einflüssen zu modernen Sounds',
  'ai.preset.history': 'Musikgeschichte',
  'ai.goal': 'Dein Sortierwunsch',
  'ai.goalPlaceholder': 'z. B. Sortiere für 3 Regalfächer nach Stimmung…',
  'ai.run': '✦ Vorschlag generieren',
  'ai.resultName': 'Name zum Speichern',
  'ai.save': 'Als Sortierung speichern',
  'ai.applyToShelf': 'Direkt in „Mein Regal“ übernehmen',
  'ai.error.noItems': 'Füge zuerst mindestens ein Medium hinzu.',
  'ai.status.running': 'Gemini analysiert deine Sammlung…',
  'ai.status.done': { one: '{count} Gruppe vorgeschlagen.', other: '{count} Gruppen vorgeschlagen.' },
  'ai.savedToast': 'KI-Sortierung „{name}“ gespeichert und aktiviert.',
  'ai.confirmApply': 'Die vorgeschlagene KI-Gruppierung direkt als neue Fächer in „Mein Regal“ übernehmen?',
  'ai.appliedToast': 'KI-Vorschlag in „Mein Regal“ übernommen.',
  // Stored with a new AI sorting when the answer leaves them out
  'ai.defaultName': 'KI-Sortierung',
  'ai.defaultGroupTitle': 'Gruppe {n}',
  'ai.restGroup.title': 'Weitere Medien',
  'ai.restGroup.rationale': 'Automatisch ergänzt',
  'gemini.error.noKey': 'Kein Gemini API-Key hinterlegt. Bitte in den Einstellungen eintragen.',
  'gemini.error.invalidKey': 'Der Gemini API-Key enthält ungültige Zeichen. Bitte in den Einstellungen neu eintragen.',
  'gemini.error.api': 'Gemini API Fehler: {message}',
  'gemini.error.emptyAnswer': 'Leere Antwort von der Gemini API.',
  'gemini.error.noJson': 'Die KI-Antwort enthielt kein gültiges JSON.',
  'gemini.error.noItems': 'Dein Katalog enthält noch keine Medien zum Sortieren.',

  // --- Gemini requests (prompts) ---
  'gemini.prompt.cover': `Du bist ein Musik-Archivar. Analysiere das Foto einer CD, Schallplatte (Vinyl), eines Covers, eines Labels oder Barcodes.
Identifiziere das Album so präzise wie möglich. Antworte ausschließlich mit einem JSON-Objekt mit exakt diesen Feldern:
{
  "artist": "Name des Interpreten / der Band",
  "title": "Titel des Albums",
  "format": "Vinyl" | "CD" | "Kassette" | "Sonstiges",
  "year": 2015,
  "genre": "Hauptgenre (z. B. Rock, Hip-Hop, Jazz, Electronic, Pop, Klassik, Neoklassik / Ambient, Metal, Indie, Soul / Funk)",
  "subgenres": ["Subgenre 1", "Subgenre 2"],
  "label": "Plattenlabel falls bekannt oder sichtbar, sonst leerer String",
  "catalogNumber": "Katalognummer falls sichtbar, sonst leerer String",
  "notes": "Kurze sachliche Info (z. B. Edition, Besonderheit, Live-Album) oder leerer String",
  "confidence": "high" | "medium" | "low"
}
Wenn etwas unklar ist, schätze plausibel oder lasse es leer (year: null). Keine Erklärtexte außerhalb des JSON.`,
  // {genres}: the collection's genres as a JSON array, most frequent first
  'gemini.prompt.coverGenres': `Genres, die schon in der Sammlung vorkommen: {genres}
Wenn eines davon passt, verwende es für "genre" genau so geschrieben; sonst nenne ein passendes Genre (wie in den Beispielen oben).`,
  // {goal}: the user's wish, {items}: the collection as JSON
  'gemini.prompt.sorting': `Du bist ein Musik-Kurator und Regal-Architekt.
Aufgabe: Erstelle eine Sortierung/Gruppierung für alle unten aufgelisteten Medien.
Wunsch des Nutzers: "{goal}"

Regeln:
1. Jede Medium-ID aus der Liste muss genau EINMAL in genau einer Gruppe vorkommen.
2. Erfinde keine IDs und lasse keine ID weg.
3. Sortiere die IDs auch innerhalb jeder Gruppe sinnvoll.
4. Antworte ausschließlich mit diesem JSON-Schema:
{
  "name": "Kurzer prägnanter Name der Sortierung (max. 35 Zeichen)",
  "description": "1 Satz Beschreibung der Sortierlogik",
  "groups": [
    {
      "title": "Gruppen- bzw. Fachname",
      "rationale": "Kurze Begründung (max. 1 Satz)",
      "itemIds": ["id-1", "id-2"]
    }
  ]
}

Medien-Katalog:
{items}`,
  'gemini.prompt.defaultGoal': 'Schlage eine sinnvolle, musikalisch stimmige Gruppierung für mein physisches Plattenregal vor (z. B. nach Stimmung, Klangwelt oder Epochen).',
  'gemini.prompt.test': 'Antworte mit {"ok": true}',

  // --- Settings ---
  'settings.title': 'Einstellungen & Datenbank',
  'settings.drive.heading': 'Google Drive Synchronisation',
  'settings.drive.intro.html': 'Legt im eigenen Drive-Ordner <code>/Plattenregal/catalog.json</code> (plus <code>/covers/</code> für Eigenfotos) an. Die App sieht ausschließlich ihre eigenen Dateien (Scope <code>drive.file</code>).',
  'settings.drive.clientId': 'Google OAuth Client-ID (Webanwendung)',
  'settings.drive.help': 'Hilfe: Google Client-ID einrichten',
  'settings.drive.autoSync': 'Änderungen automatisch mit Google Drive synchronisieren',
  'settings.drive.connect': 'Mit Google verbinden',
  'settings.drive.syncNow': 'Jetzt synchronisieren',
  'settings.drive.disconnect': 'Trennen',
  'settings.drive.reconnect': 'Neu anmelden',
  'settings.drive.presetPlaceholder': 'Voreingestellt – eigene Client-ID optional',
  'settings.drive.status.connected': 'Verbunden mit Google Drive. Letzter Stand: {last}',
  'settings.drive.status.neverSynced': 'noch nicht synchronisiert',
  'settings.drive.status.entered': 'Client-ID gespeichert, aktuell nicht verbunden.',
  'settings.drive.status.preset': 'Voreingestellte Client-ID aktiv, aktuell nicht verbunden.',
  'settings.drive.status.none': 'Noch nicht eingerichtet. Anleitung: „?“ neben der Client-ID.',
  'settings.gemini.heading': 'Gemini KI (Foto-Erkennung & Sortiervorschläge)',
  'settings.gemini.intro': 'Der API-Key bleibt ausschließlich lokal im Browser dieses Geräts gespeichert und wird niemals auf Google Drive hochgeladen.',
  'settings.gemini.key': 'Gemini API-Key',
  'settings.gemini.help': 'Hilfe: Gemini API-Key erstellen',
  'settings.gemini.model': 'Modell',
  'settings.save': 'Einstellungen speichern',
  'settings.gemini.test': 'KI-Verbindung testen',
  'settings.gemini.testing': 'Prüfe…',
  'settings.gemini.testOk': 'Verbindung erfolgreich',
  'settings.gemini.testUnexpected': 'Unerwartete Antwort',
  'settings.savedToast': 'Einstellungen lokal gespeichert.',
  'settings.config.heading': 'Geräte-Setup übertragen (Smartphone / Tablet / PC)',
  'settings.config.intro': 'Kopiert Client-ID, API-Key und Modell als kompakten Konfig-Code, damit du sie auf einem anderen Gerät nicht abtippen musst.',
  'settings.config.copy': 'Konfig-Code kopieren',
  'settings.config.paste': 'Konfig-Code einfügen',
  'config.copied': 'Konfig-Code in die Zwischenablage kopiert (enthält deinen API-Key – vertraulich behandeln).',
  'config.copyManually': 'Konfig-Code manuell kopieren:',
  'config.pastePrompt': 'Konfig-Code vom anderen Gerät einfügen:',
  'config.imported': 'Konfig-Code übernommen.',
  'config.importedConnectNext': 'Konfig-Code übernommen. Als Nächstes „Mit Google verbinden“, um deine Sammlung zu laden.',
  'config.error.empty': 'Kein Konfig-Code eingefügt.',
  'config.error.noCode': 'Das ist kein Konfig-Code. Er beginnt mit „PLATTENREGAL_CFG:“.',
  'config.error.damaged': 'Der Konfig-Code ist unvollständig oder beschädigt. Bitte auf dem anderen Gerät neu kopieren und vollständig einfügen.',
  'config.error.noData': 'Der Konfig-Code enthält weder Client-ID noch API-Key.',
  'config.error.save': 'Die Einstellungen ließen sich auf diesem Gerät nicht speichern (Browser-Speicher voll oder gesperrt).',
  'settings.data.heading': 'Datenbank Export / Import & Darstellung',
  'settings.data.exportJson': 'JSON exportieren',
  'settings.data.exportMarkdown': 'Markdown exportieren',
  'settings.data.importJson': 'JSON importieren',
  'settings.data.theme': 'Hell / Dunkel',
  'settings.data.clear': 'Lokalen Katalog leeren',
  'settings.data.confirmClear': 'Lokalen Katalog wirklich vollständig leeren? (Deine Google-Drive-Datei bleibt bis zum nächsten Sync unberührt.)',
  'settings.data.cleared': 'Lokaler Katalog geleert.',
  'demo.confirmReplace': 'Demo-Sammlung laden? Aktuelle Einträge werden ersetzt.',
  'demo.loaded': 'Demo-Sammlung geladen.',
  'import.confirm': {
    one: '{count} Medium importieren und den lokalen Katalog ersetzen?',
    other: '{count} Medien importieren und den lokalen Katalog ersetzen?'
  },
  'import.done': { one: '{count} Medium importiert.', other: '{count} Medien importiert.' },
  'import.failed': 'Import fehlgeschlagen: {message}',

  // --- Sync conflict ---
  'conflict.title': 'Synchronisations-Konflikt',
  'conflict.remoteChanged.html': 'Die Datei <code>catalog.json</code> auf Google Drive wurde seit dem letzten Abgleich auf einem anderen Gerät verändert.',
  'conflict.question': 'Wie möchtest du fortfahren?',
  'conflict.takeRemote': 'Drive-Version übernehmen',
  'conflict.uploadLocal': 'Lokale Version hochladen',
  'conflict.localEmptied': {
    one: 'Der Katalog auf diesem Gerät ist leer, auf Google Drive liegt {count} Medium.',
    other: 'Der Katalog auf diesem Gerät ist leer, auf Google Drive liegen {count} Medien.'
  },
  'conflict.noBaseline': 'Dieses Gerät wurde noch nicht mit Google Drive abgeglichen, und die Kataloge unterscheiden sich.',
  'conflict.local': 'Lokal:',
  'conflict.remote': 'Google Drive:',
  // {items}: "3 Medien", {date}: date and time of that catalog
  'conflict.summary': '{items} (Stand: {date})',

  // --- Help guides ---
  'help.gemini.title': 'Gemini API-Key erstellen',
  'help.clientId.title': 'Google Drive einrichten (Client-ID)',
  'help.gemini.intro': 'Der Key schaltet die Foto-Erkennung und die KI-Sortierung frei. Alles andere funktioniert ohne ihn.',
  'help.gemini.step1.html': 'Öffne <a href="https://aistudio.google.com/apikey" target="_blank" rel="noopener noreferrer">Google AI Studio</a> und melde dich mit deinem eigenen Google-Konto an.',
  'help.gemini.step2': 'Tippe auf „Create API key“ und erstelle einen Key.',
  'help.gemini.step3': 'Kopiere den Key und füge ihn hier in das Feld „Gemini API-Key“ ein.',
  'help.gemini.step4': 'Tippe auf „Einstellungen speichern“ und danach auf „KI-Verbindung testen“.',
  'help.gemini.noteFreeTier.html': '<strong>Kostenlose Stufe:</strong> Sie reicht für eine private Sammlung. Es gibt Limits pro Minute und pro Tag; ist das Tageslimit erreicht, geht es am nächsten Tag weiter.',
  'help.gemini.noteDataUse.html': '<strong>Datennutzung:</strong> In der kostenlosen Stufe darf Google die gesendeten Inhalte (deine Cover-Fotos, die Genres deiner Sammlung und die Medienliste für die KI-Sortierung) und die Antworten nutzen, um seine Produkte zu verbessern; dabei können auch Menschen sie lesen. Für Nutzer im EWR, in der Schweiz und im Vereinigten Königreich gelten laut den <a href="https://ai.google.dev/gemini-api/terms" target="_blank" rel="noopener noreferrer">Nutzungsbedingungen der Gemini API</a> auch in der kostenlosen Stufe die Datenregeln der bezahlten Stufe: Google nutzt die Inhalte dann nicht, um seine Produkte zu verbessern, speichert sie aber für begrenzte Zeit, um Missbrauch zu erkennen. Sende trotzdem nichts Vertrauliches.',
  'help.gemini.noteDeviceOnly.html': '<strong>Nur auf diesem Gerät:</strong> Der Key wird nie auf Google Drive gespeichert. Er steckt aber im Konfig-Code: Gib den Code nur an deine eigenen Geräte weiter.',
  'help.gemini.restrict.summary': 'Sicherer: Key nur für diese Website freigeben (Google Cloud Console)',
  'help.gemini.restrict.intro': 'Neue Keys aus AI Studio sind seit dem 28. Mai 2026 an ein Dienstkonto gebunden und lassen sich nur auf IP-Adressen einschränken. Auf dem Smartphone hilft das nicht, weil sich seine IP-Adresse ständig ändert. Einen Standard-Key aus der Google Cloud Console kannst du dagegen auf diese Website beschränken: Andere Websites können ihn dann nicht nutzen (außerhalb eines Browsers lässt sich die Sperre allerdings umgehen).',
  'help.gemini.restrict.step1.html': 'Öffne die <a href="https://console.cloud.google.com/" target="_blank" rel="noopener noreferrer">Google Cloud Console</a>, wähle dein Projekt (oder lege eines an) und aktiviere unter „APIs &amp; Dienste → Bibliothek“ die „Generative Language API“.',
  'help.gemini.restrict.step2.html': 'Erstelle unter „APIs &amp; Dienste → Anmeldedaten → Anmeldedaten erstellen → API-Schlüssel“ einen Key. Die Option, API-Aufrufe über ein Dienstkonto zu authentifizieren, nicht aktivieren.',
  'help.gemini.restrict.step3': '„API-Einschränkungen“: nur „Generative Language API“.',
  'help.gemini.restrict.step4.html': '„Anwendungseinschränkungen“: „Websites“ mit den beiden Einträgen <code><span class="help-origin">https://pavelbal.github.io</span></code> und <code><span class="help-origin">https://pavelbal.github.io</span>/*</code>.',
  'help.gemini.restrict.step5': 'Trage den Key hier ein und teste ihn wie oben. Bis die Einschränkungen greifen, kann es einige Minuten dauern.',
  'help.gemini.restrict.verification.html': 'Für die kostenlose Stufe verlangt Google bei Projekten, die nicht in AI Studio angelegt wurden, eine Verifizierung per Smartphone; ohne sie scheitert „KI-Verbindung testen“ mit HTTP 403 (<code>FREE_TIER_VERIFICATION_REQUIRED</code>). Hast du schon einen Key in AI Studio erstellt, wähle in Schritt 1 einfacher das Projekt, das AI Studio dafür angelegt hat. Alle Details: <a href="https://github.com/PavelBal/plattenregal#3-gemini-api-key-hinterlegen-f%C3%BCr-foto-erkennung--ki-sortierung" target="_blank" rel="noopener noreferrer">README, Abschnitt 3</a>.',
  'help.clientId.intro': 'Die Client-ID sagt Google, welche App sich anmeldet. Sie ist kein Passwort und nur für die Synchronisation mit Google Drive nötig.',
  'help.clientId.preset': 'Auf diesem Gerät ist bereits eine Client-ID voreingestellt. Du musst nichts eintragen.',
  'help.clientId.presetConnect': ' Tippe auf „Mit Google verbinden“.',
  'help.clientId.otherDevice.heading': 'Du nutzt die App schon auf einem anderen Gerät',
  'help.clientId.otherDevice.step1': 'Öffne dort die Einstellungen und tippe auf „Konfig-Code kopieren“.',
  'help.clientId.otherDevice.step2': 'Schicke dir den Code auf dieses Gerät, zum Beispiel als Notiz an dich selbst.',
  'help.clientId.otherDevice.step3': 'Tippe hier auf „Konfig-Code einfügen“ und füge den Code in das Feld ein, das sich öffnet.',
  'help.clientId.otherDevice.step4': 'Tippe auf „Mit Google verbinden“ und wähle dasselbe Google-Konto.',
  'help.clientId.recommended.heading': 'Jemand hat dir die App empfohlen',
  'help.clientId.recommended.step1.html': 'Bitte die Person um ihre Client-ID (sie endet auf <code>.apps.googleusercontent.com</code>), nicht um ihren Konfig-Code, denn der enthält ihren API-Key.',
  'help.clientId.recommended.step2': 'Trage die Client-ID in das Feld „Google OAuth Client-ID“ ein und tippe auf „Mit Google verbinden“.',
  'help.clientId.recommended.step3': 'Lehnt Google die Anmeldung ab, muss die Person dein Google-Konto erst als Testnutzer freischalten (oder ihre App in Google Cloud auf „In Produktion“ stellen).',
  'help.clientId.recommended.note': 'Deine Sammlung liegt in deinem eigenen Google Drive. Die andere Person sieht sie nicht.',
  'help.clientId.advanced.heading': 'Für Fortgeschrittene',
  'help.clientId.advanced.text.html': 'Lege in der Google Cloud Console eine eigene OAuth-Client-ID vom Typ „Webanwendung“ an. Als autorisierten JavaScript-Ursprung trägst du <code><span class="help-origin">https://pavelbal.github.io</span></code> ein (ohne Pfad und ohne Schrägstrich am Ende). Damit sich die App nach Ablauf der Anmeldung selbst neu verbinden kann, trägst du als autorisierte Weiterleitungs-URI <code><span class="help-redirect-uri">https://pavelbal.github.io/plattenregal/</span></code> ein (genau so, mit Pfad und mit Schrägstrich am Ende). Schritt für Schritt: <a href="https://github.com/PavelBal/plattenregal#2-google-drive-sync-einrichten-oauth-20-client-id" target="_blank" rel="noopener noreferrer">README, Abschnitt 2</a>.'
};
