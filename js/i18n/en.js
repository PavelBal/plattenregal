// English UI strings (issue #24): the same keys, placeholders, plural shape and markup as de.js
// (tests/i18n-parity.test.mjs). Read through t() / tHtml() (js/i18n/i18n.js) and the data-i18n*
// attributes in index.html. Values with markup have keys ending in .html. A value may be plural
// forms { one, other } picked by the count.
export default {
  // --- App ---
  'app.title': 'Plattenregal – CD & Vinyl Catalog',
  'app.description': 'Personal music catalog for CDs and records with photo recognition, AI sorting and Google Drive sync.',

  // --- Header ---
  'header.stats': {
    one: '{count} item ({vinyl} Vinyl · {cd} CD)',
    other: '{count} items ({vinyl} Vinyl · {cd} CD)'
  },
  'header.addMedia': 'Item',
  'header.settingsTitle': 'Settings & Google Drive',
  'header.settings': 'Settings',

  // --- Sync badge ---
  'sync.badgeTitle': 'Sync status',
  'sync.local': 'Local',
  'sync.driveActive': 'Drive active',
  'sync.driveDisconnected': 'Drive off',
  'sync.reconnect': 'Reconnect',
  // Shown while the app checks that Google answers, right before the automatic reconnect leaves the app
  'sync.connecting': 'Connecting…',
  'sync.checking': 'Checking Drive…',
  'sync.syncing': 'Syncing…',
  'sync.synced': 'Synced',
  'sync.conflict': 'Needs review',
  'sync.offline': 'Offline',
  'sync.error': 'Sync error',
  // {items}: "3 items"
  'sync.toast.pulled': 'Catalog updated from Google Drive ({items}).',
  'sync.toast.created': 'Created /Plattenregal/catalog.json on Google Drive.',
  'sync.toast.pushed': 'Catalog saved to Google Drive.',
  'sync.toast.upToDate': 'Already up to date.',
  'sync.toast.remoteTaken': 'Google Drive version applied.',
  'sync.toast.disconnected': 'Disconnected from Google Drive.',
  'sync.toast.sessionExpired': 'Google session expired. Please reconnect.',
  'sync.toast.offline': 'No connection to Google Drive.',
  'sync.toast.notConnected': 'Please connect to Google Drive first.',
  'sync.toast.needClientId': 'For Google Drive, first enter an OAuth Client ID or paste a config code.',
  'sync.error.catalogNotSaved': 'The catalog could not be saved on this device.',

  // --- Google Drive and sign-in errors ---
  'drive.error.conflict': 'The database on Google Drive was changed by another device in the meantime.',
  'drive.error.noClientId': 'Please enter a Google OAuth Client ID in the settings first.',
  'drive.error.gisMissing': 'The Google Identity Services script could not be loaded (offline or ad blocker?).',
  'drive.error.signInFailed': 'Google sign-in failed: {error}',
  'drive.error.signInCancelled': 'Google sign-in canceled or blocked ({type}).',
  'drive.error.unknownType': 'unknown',
  'drive.error.api': 'Google Drive API error ({status}): {details}',
  'drive.error.timeout': 'Google Drive is not responding (timeout).',
  'drive.error.aborted': 'Google Drive request canceled.',
  'drive.error.coverNotImage': 'The cover from Google Drive is not a readable image.',

  // --- Sortings bar ---
  'toolbar.label': 'Sortings',
  'toolbar.editShelf': 'Edit shelf',
  'toolbar.addSorting': '+ Sorting',
  'toolbar.aiSorting': '✦ AI sorting',

  // --- Search and filters ---
  'filter.label': 'Search and filters',
  'filter.searchPlaceholder': 'Search by artist, album, genre, label, notes…',
  'filter.all': 'All',
  'filter.genreLabel': 'Filter by genre',
  'filter.allGenres': 'All genres',

  // --- Formats (labels of the stored values Vinyl, CD, Kassette, Sonstiges) ---
  'format.vinyl': 'Vinyl',
  'format.cd': 'CD',
  'format.cassette': 'Cassette',
  'format.other': 'Other',

  // --- Sort fields ---
  'sortField.artist': 'Artist',
  'sortField.title': 'Album title',
  'sortField.year': 'Release year',
  'sortField.genre': 'Genre',
  'sortField.format': 'Format',
  'sortField.addedAt': 'Date added',
  'sortField.rating': 'Rating',

  // --- Builtin sortings (stored German canonical names in getDefaultSortings(), shown in the app language) ---
  'sorting.shelf.name': 'My Shelf',
  'sorting.shelf.description': 'Physical order exactly as on your shelf',
  'sorting.artist.name': 'Artist A–Z',
  'sorting.artist.description': 'Alphabetical by artist, then release year',
  'sorting.genreYear.name': 'Genre & year',
  'sorting.genreYear.description': 'Grouped by genre, chronological within',
  'sorting.recent.name': 'New arrivals',
  'sorting.recent.description': 'Most recently added items first',
  // {criteria}: "Artist (↑) → Release year (↑)" (generated when shown, never stored)
  'sorting.rules.description': 'Sorted by {criteria}',

  // --- Catalog groups ---
  'count.media': { one: '{count} item', other: '{count} items' },
  'group.decade': '{decade}s',
  'group.noYear': 'No year',
  'group.rating': '{stars} ({rating}/5)',
  'group.unrated': 'Unrated',
  'shelf.unplaced.title': 'Not on the shelf yet',
  'shelf.unplaced.subtitle': 'Assign to a section via “Edit shelf”',
  'ai.unplaced.title': 'Newly added (not in this AI sorting)',
  'ai.unplaced.subtitle': 'Added after this sorting was created',
  // Shelf sections created from a sorting (stored as created)
  'shelf.firstSection': 'Section 1',
  'shelf.firstSectionOf': 'Section 1 – {name}',

  // --- Content the app creates (stored in the language it was created in) ---
  // Shelf sections of a new or emptied catalog
  'catalog.section.vinyl': 'Section 1 – Vinyl',
  'catalog.section.cds': 'Section 2 – CDs',
  // Demo collection
  'demo.section.vinyl': 'Section 1 – Vinyl (living room, left)',
  'demo.section.cds': 'Section 2 – CDs (sideboard)',
  'demo.genre.neoclassical': 'Neoclassical / Ambient',
  'demo.notes.butterfly': '2LP gatefold pressing',
  'demo.notes.toxicity': 'First pressing, jewel case',
  'demo.notes.remember': '180g pressing, extremely clean sound',
  'demo.notes.mare': '2LP incl. artwork insert',
  'demo.notes.ram': 'Digipak with booklet',
  'demo.tag.favorite': 'Favorite',
  'demo.tag.evening': 'Evening',
  'demo.tag.classic': 'Classic',
  'demo.tag.energy': 'Energy',
  'demo.tag.relaxation': 'Relaxation',
  'demo.tag.focus': 'Focus',
  'demo.tag.atmosphere': 'Atmosphere',

  // --- Markdown export ---
  'export.markdown.heading': 'Plattenregal – Music collection',
  'export.markdown.date': 'As of',
  'export.markdown.total': 'Items in total',
  'export.markdown.sorting': 'Active sorting',
  'export.markdown.tableHeader': '| # | Artist | Album | Format | Year | Genre | Condition | Notes |',

  // --- View toggle ---
  'view.label': 'Switch view',
  'view.grid': 'Grid view',
  'view.list': 'List view',

  // --- Shared ---
  'common.close': 'Close',
  'common.cancel': 'Cancel',
  'common.save': 'Save',
  'common.loadDemo': 'Load demo collection',
  'common.needGeminiKey': 'Please add your Gemini API key in the settings first.',

  // --- Empty states ---
  'empty.title': 'Your Plattenregal is still empty',
  'empty.intro': 'Start locally with your first item or get your existing collection from Google Drive.',
  'empty.startLocal': 'Start locally (+ Item)',
  'empty.connectDrive': 'Connect to Google Drive',
  'empty.driveHint': 'Already have a collection on Google Drive? Connect first instead of loading the demo.',
  // {link}: the button to the settings (label 'header.settings')
  'empty.settingsLine': 'Gemini API key or config code: in the {link}.',
  'empty.noHits': 'No matches for your filters',
  'empty.noHitsHint': 'Adjust the search term, format or genre.',
  'catalog.sectionEmpty': 'This section is currently empty.',

  // --- Media editor ---
  'media.titleNew': 'Add new item',
  'media.noCover': 'No cover',
  'media.takePhoto': '📷 Take / choose photo',
  'media.aiAnalyze': '✦ Recognize from photo with AI',
  'media.searchCover': '🔎 Search official cover',
  'media.removeCover': 'Remove cover',
  'media.artist': 'Artist *',
  'media.artistPlaceholder': 'e.g. Kendrick Lamar',
  'media.title': 'Album title *',
  'media.titlePlaceholder': 'e.g. To Pimp a Butterfly',
  'media.format': 'Format',
  'media.year': 'Year',
  'media.rating': 'Rating',
  'media.ratingNone': 'None',
  'media.genre': 'Main genre',
  'media.genrePlaceholder': 'e.g. Hip-Hop, Jazz, Electronic',
  // Stored as the genre of an item saved without one (in the language of that moment)
  'media.genreEmpty': 'Other',
  'media.subgenres': 'Subgenres (comma-separated)',
  'media.subgenresPlaceholder': 'e.g. Jazz Rap, Conscious',
  'media.label': 'Record label',
  'media.labelPlaceholder': 'e.g. Columbia',
  'media.catalogNumber': 'Catalog number',
  'media.catalogNumberPlaceholder': 'e.g. MOVLP123',
  'media.condition': 'Condition',
  'media.conditionNone': '– Not specified –',
  'media.shelfSection': 'Shelf section (“My Shelf”)',
  'media.tags': 'Tags (comma-separated)',
  'media.tagsPlaceholder': 'e.g. Favorite, Evening, 180g',
  'media.notes': 'Notes',
  'media.notesPlaceholder': 'Pressing, special features, memories…',
  'media.titleEdit': 'Edit item',
  'media.coverPreview': 'Cover preview',
  'media.notInShelf': '– Not on the shelf –',
  'media.status.compressing': 'Compressing image…',
  'media.status.photoReady': 'Photo ready ({size} KB). Start AI recognition now or fill in the fields yourself.',
  'media.status.analyzing': 'Analyzing cover with Gemini…',
  // {confidence}: one of media.confidence.*
  'media.status.recognized': 'Recognized (confidence: {confidence}). You can keep your photo or choose an official cover below.',
  'media.confidence.high': 'high',
  'media.confidence.medium': 'medium',
  'media.confidence.low': 'low',
  'media.recognizedToast': 'Metadata recognized from the photo.',
  'media.status.searchingCovers': 'Searching official covers…',
  'media.status.noCovers': 'No covers found.',
  'media.status.officialChosen': 'Official cover ({source}) chosen.',
  'media.error.photoUnusable': 'The photo could not be processed. Please choose another image.',
  'media.error.searchNeedsText': 'Please enter an artist or album title first.',
  'media.confirmDelete': 'Really delete this item from the catalog?',
  'media.added': 'Item added.',
  'media.saved': 'Changes saved.',
  'media.deleted': 'Item deleted.',
  'media.sessionOnlyPhoto': 'The photo is saved for this session only and is not on Google Drive yet – sync online before reloading.',
  'cover.error.unreadable': 'The image could not be read.',
  'cover.error.invalidFormat': 'Invalid image format.',
  'media.delete': 'Delete',

  // --- Shelf editor ---
  'shelf.title': 'Edit My Shelf',
  'shelf.newSectionPlaceholder': 'New section (e.g. Section 3 – Jazz & Soul)',
  'shelf.addSection': '+ Add section',
  'shelf.adoptLabel': 'Apply a sorting to the shelf',
  'shelf.adopt': 'Apply to shelf',
  'shelf.hint': 'Drag and drop items to the position you want, or use the arrows and the section menu on a phone or tablet.',
  'shelf.done': 'Done',
  'shelf.editor.itemUp': 'Move up',
  'shelf.editor.itemDown': 'Move down',
  'shelf.editor.moveItem': 'Move to another section',
  'shelf.editor.removeItem': 'Remove from shelf',
  'shelf.editor.sectionName': 'Section name',
  'shelf.editor.sectionUp': 'Move section up',
  'shelf.editor.sectionDown': 'Move section down',
  'shelf.editor.sectionDelete': 'Delete section',
  'shelf.editor.sectionEmpty': 'Empty – drag an item here or assign one from another section.',
  'shelf.editor.unplaced': 'Not on the shelf yet ({count})',
  'shelf.editor.assign': 'Assign section…',
  'shelf.editor.confirmDelete': 'Delete section? Its items stay in the catalog and are marked as “not on the shelf”.',
  'shelf.editor.confirmAdopt': 'Replace the current shelf order with “{name}”?',
  'shelf.editor.adopted': 'Sorting “{name}” applied to “My Shelf”.',

  // --- Sortings manager ---
  'sortManager.title': 'Manage sortings',
  'sortManager.newHeading': 'Create new rule sorting',
  'sortManager.name': 'Name *',
  'sortManager.namePlaceholder': 'e.g. Chronological by format',
  'sortManager.groupBy': 'Grouping',
  'sortManager.criterion1': '1. Sort by',
  'sortManager.ascLong': 'Ascending (A–Z / old→new)',
  'sortManager.descLong': 'Descending (Z–A / new→old)',
  'sortManager.criterion2': '2. Then by (optional)',
  'sortManager.asc': 'Ascending',
  'sortManager.desc': 'Descending',
  'sortManager.criterion3': '3. Then by (optional)',
  'sortManager.save': 'Save sorting',
  'sortManager.cancelEdit': 'Cancel editing',
  'sortManager.savedHeading': 'Saved custom & AI sortings',
  'sortManager.fieldNone': '– None –',
  'sortManager.noneSaved': 'No custom or AI sortings saved yet.',
  'sortManager.typeAi': '✦ AI sorting',
  'sortManager.typeRules': 'Rule sorting',
  'sortManager.activate': 'Activate',
  'sortManager.edit': 'Edit',
  'sortManager.editHeading': 'Edit sorting “{name}”',
  'sortManager.confirmDelete': 'Delete this saved sorting?',
  'sortManager.saved': 'Sorting “{name}” saved.',

  // --- Groupings ---
  'groupBy.none': 'No grouping',
  'groupBy.genre': 'By genre',
  'groupBy.format': 'By format (Vinyl/CD)',
  'groupBy.decade': 'By decade',
  'groupBy.artistLetter': 'By first letter',
  'groupBy.rating': 'By rating',

  // --- AI sorting ---
  'ai.title': '✦ AI sorting suggestion',
  'ai.intro': 'Let Gemini suggest a new grouping for your collection. You can save the suggestion as a sorting of its own or apply it directly to “My Shelf”.',
  'ai.preset.moodPrompt': 'Group by mood and time of day (e.g. focus, relaxed evening, energy)',
  'ai.preset.mood': 'Mood & time of day',
  'ai.preset.shelvesPrompt': 'Arrange the collection for 4 physical shelf sections by sonic kinship',
  'ai.preset.shelves': '4 shelf sections (sound)',
  'ai.preset.vinylCdPrompt': 'Separate vinyl and CDs and group each sensibly by style and era',
  'ai.preset.vinylCd': 'Vinyl/CD + eras',
  'ai.preset.historyPrompt': 'Create a journey through music history from the oldest influences to modern sounds',
  'ai.preset.history': 'Music history',
  'ai.goal': 'Your sorting request',
  'ai.goalPlaceholder': 'e.g. Sort for 3 shelf sections by mood…',
  'ai.run': '✦ Generate suggestion',
  'ai.resultName': 'Name to save',
  'ai.save': 'Save as sorting',
  'ai.applyToShelf': 'Apply directly to “My Shelf”',
  'ai.error.noItems': 'Add at least one item first.',
  'ai.status.running': 'Gemini is analyzing your collection…',
  'ai.status.done': { one: '{count} group suggested.', other: '{count} groups suggested.' },
  'ai.savedToast': 'AI sorting “{name}” saved and activated.',
  'ai.confirmApply': 'Apply the suggested AI grouping directly as new sections in “My Shelf”?',
  'ai.appliedToast': 'AI suggestion applied to “My Shelf”.',
  // Stored with a new AI sorting when the answer leaves them out
  'ai.defaultName': 'AI sorting',
  'ai.defaultGroupTitle': 'Group {n}',
  'ai.restGroup.title': 'More items',
  'ai.restGroup.rationale': 'Added automatically',
  'gemini.error.noKey': 'No Gemini API key set. Please enter it in the settings.',
  'gemini.error.invalidKey': 'The Gemini API key contains invalid characters. Please enter it again in the settings.',
  'gemini.error.api': 'Gemini API error: {message}',
  'gemini.error.emptyAnswer': 'Empty answer from the Gemini API.',
  'gemini.error.noJson': 'The AI answer contained no valid JSON.',
  'gemini.error.noItems': 'Your catalog has no items to sort yet.',

  // --- Gemini requests (prompts) ---
  'gemini.prompt.cover': `You are a music archivist. Analyze the photo of a CD, a record (vinyl), a cover, a label or a barcode.
Identify the album as precisely as possible. Answer only with a JSON object with exactly these fields:
{
  "artist": "Name of the artist / band",
  "title": "Title of the album",
  "format": "Vinyl" | "CD" | "Kassette" | "Sonstiges",
  "year": 2015,
  "genre": "Main genre in English (e.g. Rock, Hip-Hop, Jazz, Electronic, Pop, Classical, Neoclassical / Ambient, Metal, Indie, Soul / Funk)",
  "subgenres": ["Subgenre 1", "Subgenre 2"],
  "label": "Record label if known or visible, otherwise an empty string",
  "catalogNumber": "Catalog number if visible, otherwise an empty string",
  "notes": "Short factual info in English (e.g. edition, special feature, live album) or an empty string",
  "confidence": "high" | "medium" | "low"
}
"format" takes exactly one of these values: "Kassette" means cassette, "Sonstiges" means any other format.
If something is unclear, make a plausible guess or leave it empty (year: null). No explanations outside the JSON.`,
  // {genres}: the collection's genres as a JSON array, most frequent first
  'gemini.prompt.coverGenres': `Genres already in the collection: {genres}
If one of them fits, use it for "genre" exactly as written there; otherwise name the genre in English.`,
  // {goal}: the user's wish, {items}: the collection as JSON
  'gemini.prompt.sorting': `You are a music curator and shelf architect.
Task: Create a sorting/grouping for all items listed below.
The user's wish: "{goal}"

Rules:
1. Every item ID from the list must appear exactly ONCE in exactly one group.
2. Do not invent IDs and do not leave out any ID.
3. Order the IDs sensibly within each group as well.
4. Write the name, the description, the group titles and the rationales in English.
5. Answer only with this JSON schema:
{
  "name": "Short, concise name of the sorting (max. 35 characters)",
  "description": "1-sentence description of the sorting logic",
  "groups": [
    {
      "title": "Group or section name",
      "rationale": "Short reason (max. 1 sentence)",
      "itemIds": ["id-1", "id-2"]
    }
  ]
}

Item catalog:
{items}`,
  'gemini.prompt.defaultGoal': 'Suggest a sensible, musically coherent grouping for my physical record shelf (e.g. by mood, sound or era).',
  'gemini.prompt.test': 'Answer with {"ok": true}',

  // --- Settings ---
  'settings.title': 'Settings & database',
  'settings.drive.heading': 'Google Drive sync',
  'settings.drive.intro.html': 'Creates <code>/Plattenregal/catalog.json</code> (plus <code>/covers/</code> for own photos) in your own Drive folder. The app only sees its own files (scope <code>drive.file</code>).',
  'settings.drive.clientId': 'Google OAuth Client ID (web application)',
  'settings.drive.help': 'Help: set up a Google Client ID',
  'settings.drive.autoSync': 'Sync changes with Google Drive automatically',
  'settings.drive.connect': 'Connect with Google',
  'settings.drive.syncNow': 'Sync now',
  'settings.drive.disconnect': 'Disconnect',
  'settings.drive.reconnect': 'Sign in again',
  'settings.drive.presetPlaceholder': 'Preset – your own Client ID is optional',
  'settings.drive.status.connected': 'Connected to Google Drive. Last synced: {last}',
  'settings.drive.status.neverSynced': 'never',
  'settings.drive.status.entered': 'Client ID saved, currently not connected.',
  'settings.drive.status.preset': 'Preset Client ID active, currently not connected.',
  'settings.drive.status.none': 'Not set up yet. Guide: “?” next to the Client ID.',
  'settings.gemini.heading': 'Gemini AI (photo recognition & sorting suggestions)',
  'settings.gemini.intro': 'The API key is stored only locally in this device’s browser and is never uploaded to Google Drive.',
  'settings.gemini.key': 'Gemini API key',
  'settings.gemini.help': 'Help: create a Gemini API key',
  'settings.gemini.model': 'Model',
  'settings.save': 'Save settings',
  'settings.gemini.test': 'Test AI connection',
  'settings.gemini.testing': 'Checking…',
  'settings.gemini.testOk': 'Connection successful',
  'settings.gemini.testUnexpected': 'Unexpected answer',
  'settings.savedToast': 'Settings saved locally.',
  'settings.config.heading': 'Transfer device setup (phone / tablet / PC)',
  'settings.config.intro': 'Copies the Client ID, API key and model as a compact config code, so you do not have to type them on another device.',
  'settings.config.copy': 'Copy config code',
  'settings.config.paste': 'Paste config code',
  'config.copied': 'Config code copied to the clipboard (contains your API key – keep it confidential).',
  'config.copyManually': 'Copy the config code manually:',
  'config.pastePrompt': 'Paste the config code from the other device:',
  'config.imported': 'Config code applied.',
  'config.importedConnectNext': 'Config code applied. Next, “Connect with Google” to load your collection.',
  'config.error.empty': 'No config code pasted.',
  'config.error.noCode': 'This is not a config code. It starts with “PLATTENREGAL_CFG:”.',
  'config.error.damaged': 'The config code is incomplete or damaged. Please copy it again on the other device and paste all of it.',
  'config.error.noData': 'The config code contains neither a Client ID nor an API key.',
  'config.error.save': 'The settings could not be saved on this device (browser storage full or blocked).',
  'settings.data.heading': 'Database export / import & appearance',
  'settings.data.exportJson': 'Export JSON',
  'settings.data.exportMarkdown': 'Export Markdown',
  'settings.data.importJson': 'Import JSON',
  'settings.data.theme': 'Light / Dark',
  'settings.data.clear': 'Clear local catalog',
  'settings.data.confirmClear': 'Really clear the local catalog completely? (Your Google Drive file stays untouched until the next sync.)',
  'settings.data.cleared': 'Local catalog cleared.',
  'demo.confirmReplace': 'Load the demo collection? The current entries will be replaced.',
  'demo.loaded': 'Demo collection loaded.',
  'import.confirm': {
    one: 'Import {count} item and replace the local catalog?',
    other: 'Import {count} items and replace the local catalog?'
  },
  'import.done': { one: '{count} item imported.', other: '{count} items imported.' },
  'import.failed': 'Import failed: {message}',

  // --- Sync conflict ---
  'conflict.title': 'Sync conflict',
  'conflict.remoteChanged.html': 'The file <code>catalog.json</code> on Google Drive was changed on another device since the last sync.',
  'conflict.question': 'How do you want to continue?',
  'conflict.takeRemote': 'Use Drive version',
  'conflict.uploadLocal': 'Upload local version',
  'conflict.localEmptied': {
    one: 'The catalog on this device is empty; Google Drive holds {count} item.',
    other: 'The catalog on this device is empty; Google Drive holds {count} items.'
  },
  'conflict.noBaseline': 'This device has not been synced with Google Drive yet, and the catalogs differ.',
  'conflict.local': 'Local:',
  'conflict.remote': 'Google Drive:',
  // {items}: "3 items", {date}: date and time of that catalog
  'conflict.summary': '{items} (as of {date})',

  // --- Help guides ---
  'help.gemini.title': 'Create a Gemini API key',
  'help.clientId.title': 'Set up Google Drive (Client ID)',
  'help.gemini.intro': 'The key unlocks photo recognition and AI sorting. Everything else works without it.',
  'help.gemini.step1.html': 'Open <a href="https://aistudio.google.com/apikey" target="_blank" rel="noopener noreferrer">Google AI Studio</a> and sign in with your own Google account.',
  'help.gemini.step2': 'Tap “Create API key” and create a key.',
  'help.gemini.step3': 'Copy the key and paste it here into the “Gemini API key” field.',
  'help.gemini.step4': 'Tap “Save settings” and then “Test AI connection”.',
  'help.gemini.noteFreeTier.html': '<strong>Free tier:</strong> It is enough for a private collection. There are limits per minute and per day; once the daily limit is reached, you can continue the next day.',
  'help.gemini.noteDataUse.html': '<strong>Data use:</strong> On the free tier, Google may use the content you send (your cover photos, your collection’s genres and the item list for AI sorting) and the responses to improve its products; human reviewers may read them. For users in the EEA, Switzerland and the United Kingdom, the <a href="https://ai.google.dev/gemini-api/terms" target="_blank" rel="noopener noreferrer">Gemini API terms</a> apply the paid tier’s data rules to the free tier as well: Google then does not use the content to improve its products, but stores it for a limited time to detect abuse. Still, do not send anything confidential.',
  'help.gemini.noteDeviceOnly.html': '<strong>Only on this device:</strong> The key is never stored on Google Drive. It is part of the config code, though: share the code only with your own devices.',
  'help.gemini.restrict.summary': 'Safer: allow the key only for this website (Google Cloud Console)',
  'help.gemini.restrict.intro': 'Since May 28, 2026, new keys from AI Studio are bound to a service account and can only be restricted to IP addresses. That does not help on a phone, because its IP address changes all the time. A standard key from the Google Cloud Console, on the other hand, can be restricted to this website: other websites cannot use it then (outside a browser, though, the restriction can be bypassed).',
  'help.gemini.restrict.step1.html': 'Open the <a href="https://console.cloud.google.com/" target="_blank" rel="noopener noreferrer">Google Cloud Console</a>, choose your project (or create one) and enable the “Generative Language API” under “APIs &amp; Services → Library”.',
  'help.gemini.restrict.step2.html': 'Create a key under “APIs &amp; Services → Credentials → Create credentials → API key”. Do not enable the option to authenticate API calls through a service account.',
  'help.gemini.restrict.step3': '“API restrictions”: only “Generative Language API”.',
  'help.gemini.restrict.step4.html': '“Application restrictions”: “Websites” with the two entries <code><span class="help-origin">https://pavelbal.github.io</span></code> and <code><span class="help-origin">https://pavelbal.github.io</span>/*</code>.',
  'help.gemini.restrict.step5': 'Enter the key here and test it as above. It can take a few minutes until the restrictions take effect.',
  'help.gemini.restrict.verification.html': 'For the free tier, Google requires phone verification for projects that were not created in AI Studio; without it, “Test AI connection” fails with HTTP 403 (<code>FREE_TIER_VERIFICATION_REQUIRED</code>). If you have already created a key in AI Studio, it is easier to choose, in step 1, the project AI Studio created for it. All details: <a href="https://github.com/PavelBal/plattenregal#3-gemini-api-key-hinterlegen-f%C3%BCr-foto-erkennung--ki-sortierung" target="_blank" rel="noopener noreferrer">README, section 3 (in German)</a>.',
  'help.clientId.intro': 'The Client ID tells Google which app is signing in. It is not a password and is only needed for syncing with Google Drive.',
  'help.clientId.preset': 'A Client ID is already preset on this device. You do not need to enter anything.',
  'help.clientId.presetConnect': ' Tap “Connect with Google”.',
  'help.clientId.otherDevice.heading': 'You already use the app on another device',
  'help.clientId.otherDevice.step1': 'Open the settings there and tap “Copy config code”.',
  'help.clientId.otherDevice.step2': 'Send the code to this device, for example as a note to yourself.',
  'help.clientId.otherDevice.step3': 'Tap “Paste config code” here and paste the code into the field that opens.',
  'help.clientId.otherDevice.step4': 'Tap “Connect with Google” and choose the same Google account.',
  'help.clientId.recommended.heading': 'Someone recommended the app to you',
  'help.clientId.recommended.step1.html': 'Ask the person for their Client ID (it ends in <code>.apps.googleusercontent.com</code>), not for their config code, because that contains their API key.',
  'help.clientId.recommended.step2': 'Enter the Client ID in the “Google OAuth Client ID” field and tap “Connect with Google”.',
  'help.clientId.recommended.step3': 'If Google refuses the sign-in, the person first has to add your Google account as a test user (or set their app in Google Cloud to “In production”).',
  'help.clientId.recommended.note': 'Your collection is stored in your own Google Drive. The other person cannot see it.',
  'help.clientId.advanced.heading': 'For advanced users',
  'help.clientId.advanced.text.html': 'Create your own OAuth Client ID of the type “Web application” in the Google Cloud Console. As the authorized JavaScript origin, enter <code><span class="help-origin">https://pavelbal.github.io</span></code> (without a path and without a trailing slash). So that the app can reconnect by itself when the sign-in has expired, enter <code><span class="help-redirect-uri">https://pavelbal.github.io/plattenregal/</span></code> as the authorized redirect URI (exactly like this, with the path and the trailing slash). Step by step: <a href="https://github.com/PavelBal/plattenregal#2-google-drive-sync-einrichten-oauth-20-client-id" target="_blank" rel="noopener noreferrer">README, section 2 (in German)</a>.'
};
