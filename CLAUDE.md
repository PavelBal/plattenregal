# CLAUDE.md – Plattenregal

Zero-build PWA (HTML, CSS, ES modules) for cataloging vinyl, CDs, cassettes and other media. Served statically by GitHub Pages from the repo root of `main`. The UI language is German; keep new UI strings German.

## Invariants (never break)

1. **No build step.** No bundler, no `package.json`, no transpiling, no CSS/JS CDNs (the only external script is Google Identity Services in `index.html`). Everything must run as-is from GitHub Pages. `.nojekyll` keeps Pages from running Jekyll.
2. **Secrets stay local.** `geminiApiKey` and a Client ID the user enters (`googleClientId`) live only in `localStorage` (`plattenregal_settings_v1`), the Drive access token only in `localStorage` (`plattenregal_gdrive_token`), the Google account email only as `driveAccountHint` in the settings. None of them may enter the catalog object, `catalog.json` on Drive, JSON exports or Git; the token and the account email also stay out of the Konfig-Code. The only Client ID allowed in Git is the optional public OAuth Web Client ID in `DEFAULT_GOOGLE_CLIENT_ID` (`js/storage/storage-interface.js`, default `''`). It is a fallback at sign-in (`effectiveGoogleClientId()`), never copied into settings, the catalog, exports or the Konfig-Code. No API key, client secret or token ever enters Git.
3. **Service worker.** When adding, renaming or removing any app file, update `APP_SHELL` in `sw.js` and bump `CACHE_NAME` (`plattenregal-shell-vN`). Other caches must not use the `plattenregal-shell-` prefix, because `activate` deletes those.
4. **Offline first.** Every change is saved locally first. Google Drive sync is optional and must stay defensive: conflicts are detected via Drive `modifiedTime` and never overwritten silently. `pushCatalog()` compares the remote `modifiedTime` right before the upload with `cached.lastRemoteModifiedTime`: the baseline, or (as `expectedRemoteModifiedTime` from `pushToDrive()`) the remote state the sync or the conflict dialog showed. A missing value counts as a conflict for an existing `catalog.json`. The app never force-pushes; the adapter keeps `force` only as API (unit-tested), and it skips only this comparison, never the trashed-file check.
   - **Deadlines and aborts:** every Drive request has its own deadline, which also covers reading the body (20 s metadata, lookups and folders, 30 s catalog download and upload, 60 s covers; constants at the top of `google-drive-adapter.js`). A missed deadline counts as a network error ("Offline"; a toast only for manual runs) and frees the sync lock; there is no automatic retry and no overall sync deadline. `bumpSyncEpoch()` is the only way to change the epoch; it clears the pending upload stamps and aborts running requests: "Trennen" and an account switch abort all of them, "Lokalen Katalog leeren" only reads (an upload in flight finishes; the epoch check drops its result). Aborted requests show no toast or error badge. A cover upload that misses its deadline ends the sync pass; other cover errors skip that photo.
5. **Three-way sync.** `syncWithDrive()` in `main.js` compares local `catalog.updatedAt` and the Drive `modifiedTime` with the baseline of the last successful sync (`lastSyncedLocalUpdatedAt`, `lastRemoteModifiedTime`, settings only) and lets `decideSyncAction()` pick pull / push / conflict / no-op. Without a baseline it compares the catalogs: empty local pulls, empty Drive pushes, equal `updatedAt` adopts the baseline, anything else is a conflict. With a baseline, both sides changed and equal `updatedAt` also adopts (an upload that reached Drive while its answer was lost). The baseline is written only after an applied pull, a successful push, an adopted equal state or when Drive holds one of this device's unconfirmed uploads (`pendingPushStamps`), never before the decision or when the conflict dialog is closed without a choice ("Lokalen Katalog leeren" clears it). An empty local catalog never auto-pushes over a non-empty Drive catalog. Syncs and the conflict dialog's choices run one at a time (`withSyncLock`). Three rules keep later work from being lost:
   - **Rule 1, epochs:** `syncEpoch` changes, only through `bumpSyncEpoch()`, on "Trennen", an account switch and "Lokalen Katalog leeren" (which runs at once and clears the baseline, so the next sync pulls). A sync, push, conflict choice or shown conflict from an older epoch abandons itself and writes nothing (catalog, settings, baseline, success badge).
   - **Rule 2, one gate for pulls:** `commitPull()` is the only place a Drive version replaces the local catalog, for every caller (automatic, manual, conflict choice). It applies only in the decision's epoch, while the local `updatedAt` equals the decision's stamp and no editor dialog (media, shelf, sortings, AI sort) is open. Otherwise it applies nothing and sets `pendingSync` (interactive OR-ed), a fresh sync that runs when no editor is open (an automatic one only with auto-sync on and a valid token). Conflicts wait the same way; Settings and the conflict dialog do not block. A resume never syncs while a dialog is open; it leaves `pendingSync` for the close.
   - **Rule 3, conflict basis:** the dialog stores `{ epoch, localStamp, remoteModifiedTime }`. A choice checks it when it runs under the lock: after an epoch change it does nothing; if the catalog was edited or Drive changed meanwhile it only requests a fresh sync, which asks again with current numbers. "Lokale Version hochladen" uploads only the catalog and over the Drive version the dialog showed; "Drive-Version übernehmen" goes through the Rule 2 gate. A recorded baseline closes any conflict still shown.

   **Pending uploads.** `pushToDrive()` adds one entry per upload attempt, the snapshot's `updatedAt`, to `settings.pendingPushStamps` (newest last, at most `MAX_PENDING_PUSH_STAMPS` = 5 entries, oldest dropped first) right before the upload, with no await in between, through a guarded writer: a failed write is only logged and never stops the upload. A retry of an unchanged snapshot adds a second entry, because the first attempt may still land after the retry was confirmed. One entry (the newest of that stamp) is removed when an upload of it is confirmed, when `pushCatalog()` refuses the attempt with `SyncConflictError` (Drive changed, nothing was sent) or when a sync sees that snapshot in a Drive version this device has not accounted for yet (both adopt paths; `isUnaccountedRemote()`: any version without a baseline, otherwise one whose `modifiedTime` differs from `lastRemoteModifiedTime`); every other failure keeps it, because that upload may have reached Drive. A confirmed upload and both adopt paths store the removal in the same settings write as the baseline (`recordBaseline()` with extra fields; the confirmation also carries the Drive IDs): a failed write stores neither (memory holds both), so after a reload the old baseline and the full list come back, and a stale entry for the confirmed attempt is harmless; separate writes could leave a removed entry with the old baseline, and the next sync would then settle a second entry (the timed-out attempt's) for the same version. All other entries stay until the cap or an epoch change, because none of these says whether another attempt is still on its way. `bumpSyncEpoch()` clears the list. Re-reading the baseline's own Drive version (for example a confirmed retry, downloaded again because the local catalog was emptied) never counts: it says nothing about an earlier attempt still on its way, so the entries stay and the ordinary table decides (the emptied catalog asks). If the downloaded Drive catalog's `updatedAt` is listed and that version is not accounted for yet, `decideSyncAction()` answers, with or without a baseline, `adopt-baseline` when it equals the local one (a late attempt of the snapshot this device still holds: adopted, never pulled) and otherwise `adopt-own-upload`: the sync records the baseline (remote `modifiedTime`, that stamp), drops one entry and decides again, so newer local work is pushed without a dialog and the older snapshot is never pulled (a lost upload answer followed by an edit; a timed-out upload that lands after a newer push or after a confirmed retry). The adopt pass does not count against `MAX_SYNC_ATTEMPTS`; each one removes an entry and makes that Drive version the baseline's, so the same version never counts twice and the loop still ends. An emptied local catalog still asks. The stamps live only in the settings: never in the catalog, `catalog.json`, exports or the Konfig-Code.

   Known limit: an entry stays listed until an upload of its stamp is confirmed or refused, the stamp is seen in a Drive version not yet accounted for, the list exceeds 5 entries or the epoch changes. If another device re-uploads exactly that snapshot by a conflict choice while the stamp is still listed, this device treats it as its own upload and pushes its newer catalog without a dialog; no item data is lost, because the snapshot is this device's own older state.

## Structure

```text
index.html               App shell + all <dialog> modals (IDs are referenced from js/ui/*)
manifest.webmanifest     PWA manifest (start_url ./index.html, scope ./)
sw.js                    Network-first service worker, app-shell cache
css/styles.css           Dark/light theme, format badges (.badge-*/.pill-* per format)
icons/                   icon.svg, icon-192.png, icon-512.png
js/main.js               State, rendering orchestration, persistence, Drive sync lifecycle
js/schema.js             Schema v3, normalizeItem(), migrateCatalog() (v0/v1/v2 → v3), demo data
js/core/sorting-engine.js       applySorting() for shelf / rules / ai; convertSortingToShelfSections()
js/core/sync-decision.js        decideSyncAction(), needsRemoteCatalog(), conflictReason(), pending upload stamp helpers: pure sync decision
js/storage/storage-interface.js localStorage (catalog, settings) + Cache API for own cover photos; optional preset
                         Client ID (DEFAULT_GOOGLE_CLIENT_ID, effectiveGoogleClientId(): entered ID, else preset)
js/storage/google-drive-adapter.js  GIS OAuth token client (drive.file), Drive REST v3, conflict check, request deadlines
js/services/gemini-service.js   Photo → metadata, AI sorting suggestions (default gemini-3.5-flash-lite; the old default gemini-2.5-flash becomes it on load, save and Konfig-Code import)
js/services/cover-service.js    JPEG compression (max 640 px), iTunes search, MusicBrainz/CAA fallback
js/services/export-service.js   JSON export/import, Markdown export of the active view
js/ui/*.js               catalog-view, media-modal, shelf-editor, sort-manager, settings-modal
tests/                   Dev-only tests (*.test.mjs unit, e2e/*.py Playwright). Not in APP_SHELL, but publicly
                         served by Pages: fake tokens, IDs and emails only
```

## Schema v3 (catalog object)

```text
{ schemaVersion: 3, updatedAt: ISO, revision: int,
  items: [Item], shelf: { sections: [{ id, name, itemIds: [id] }] },
  sortings: [Sorting] }

Item: id, artist, title, format ('Vinyl'|'CD'|'Kassette'|'Sonstiges'), year|null, genre,
      subgenres[], label, catalogNumber, condition, rating 0–5, notes, tags[],
      coverUrl (official cover URL), coverDriveFileId|null, hasLocalCover, addedAt, updatedAt

Sorting:
  shelf  – builtin 'builtin-shelf' ("Mein Regal"); order comes from shelf.sections
  rules  – groupBy ('none'|'genre'|'format'|'decade'|'artistLetter'|'rating'), criteria[≤3] {field, direction}
  ai     – snapshot: description, prompt, createdAt, groups [{ id, title, rationale, itemIds }]
```

- Builtin sortings (`builtin-*`) are always regenerated by `migrateCatalog()`; only custom sortings are stored as-is.
- Every catalog loaded from localStorage, Drive or a JSON import goes through `migrateCatalog()`. Schema changes need a bumped `SCHEMA_VERSION` and a migration path there.
- An item belongs to at most one shelf section; items in none show as "Noch nicht im Regal einsortiert".
- The active sorting is a per-device view, not catalog data: `settings.activeSortingId` (null = "Mein Regal", also the fallback when the sorting no longer exists). Switching it never touches `updatedAt` and never syncs; saving or deleting a sorting does. "Lokalen Katalog leeren" and "Demo-Sammlung laden" reset it to "Mein Regal"; a JSON import keeps it. v3 dropped the v2 field `activeSortingId`: `main.js` moves this device's stored v2 value into the settings at startup, before any catalog save, and stores the migrated catalog without a new stamp. Pulls and imports ignore the field.

## Storage keys

- localStorage: `plattenregal_catalog_v2` (catalog), `plattenregal_settings_v1` (settings incl. secrets, Drive IDs, sync baseline, `pendingPushStamps` (unconfirmed own uploads), `driveAccountHint` (Google account email used as `login_hint`), `activeSortingId` (this device's view), theme, viewMode), `plattenregal_gdrive_token` (OAuth access token + `expiresAt`, kept until expiry so a relaunched PWA stays connected)
- sessionStorage: none. A legacy `plattenregal_gdrive_token` entry from older versions is removed at startup, never adopted.
- Cache API: `plattenregal-covers-v1` (own photos keyed `./_local_covers/<id>.jpg`), `plattenregal-shell-vN`
- Drive: `/Plattenregal/catalog.json`, `/Plattenregal/covers/<itemId>.jpg`

## Checks before committing

`node --check` on a plain `.js` file without a `package.json` silently passes ES-module syntax errors. Check modules as ESM in a temp copy:

```bash
tmp=$(mktemp -d) && cp -r js "$tmp/" && echo '{"type":"module"}' > "$tmp/package.json" \
  && (cd "$tmp" && for f in $(find js -name '*.js'); do node --check "$f" || echo "FAIL $f"; done) \
  && node --check sw.js
```

Also confirm that every new or renamed file is in `APP_SHELL`, and that IDs used via `getElementById` exist in `index.html`. Write line breaks inside string literals as `'\r\n'` escapes, never as raw characters (multipart bodies for Drive need CRLF).

Run locally with `python3 -m http.server 8000` (ES modules do not work over `file://`).

## Tests

Tests live in `tests/` (not app files, so not in `APP_SHELL`). Run both from the repo root:

```bash
node --test tests/*.test.mjs                 # unit tests (Node 22, no package.json; `node --test tests/` does not work)
for f in tests/e2e/*.py; do python3 -I "$f" "$PWD" || echo "FAIL $f"; done   # E2E, needs Playwright
```

- Unit tests (`*.test.mjs`) import `../js/...` directly and stub browser globals (`localStorage`, `sessionStorage`, `window.google`, `fetch`).
- E2E scripts serve the repo root on a free port, run headless Chrome (`/usr/bin/google-chrome` if present, else Playwright's bundled Chromium) with all external hosts blocked, mock Google Identity Services via `add_init_script` and fake the Drive REST endpoints via `page.route`. Each prints `E2E PASS` and exits 0 on success.
- Drive sign-in rules the tests guard (`drive_auth.py`): no `requestAccessToken` call without a user tap; a missing or expired token shows the badge "Neu verbinden" (warn), also when it runs out while the app stays open (one timer for the token's expiry, scenario 33) or while a request that still succeeds is running (a success badge needs a valid token, scenario 34); tapping it reconnects with `prompt: ''` and `login_hint`. Its default fixture has auto-sync off; `AUTO_SYNC` opts in.
- Schema and view rules the tests guard (`schema.test.mjs`, `drive_sync.py` 47–55): v2 → v3 keeps `updatedAt`; a sorting switch sends no request; the v2 update keeps this device's view without an upload and survives a failed write; a failed view write never stops a render, a catalog save or a sync; pulls, imports, exports and the Konfig-Code carry no view; "Leeren" and the demo reset it. In `drive_sync.py`, `edit_locally()` is a real catalog edit (an item's notes), because a sorting switch is not one.
- Onboarding and preset rules the tests guard (`settings.test.mjs`, `repo-guard.test.mjs`, `drive_auth.py` 26–34, `drive_sync.py` 130): the empty state (no items only; the filter-empty state is unchanged) offers "Lokal starten (+ Medium)", "Mit Google Drive verbinden" plus hint (only while Drive is not connected; back when the token expires), "Demo-Sammlung laden" and "Einstellungen". With a Client ID the Drive button calls `requestAccessToken` once, synchronously inside the click, and the sync pulls an existing catalog without a dialog (an expired token reconnects with `login_hint`; a second tap during sign-in does nothing); without one Settings opens at the Client ID field with a toast. An entered Client ID wins over the preset; the preset never reaches `localStorage`, exports or the Konfig-Code, and a Konfig-Code without a Client ID keeps the entered one. The E2E scripts serve their own preset (`''` by default), so they pass whatever the repository ships. No API key, client secret or token in any repository text file; the shipped preset is `''` or a `….apps.googleusercontent.com` ID. The first-connect (no-baseline) conflict highlights and focuses neither choice.
- Gemini model rules the tests guard (`gemini-service.test.mjs`, `settings.test.mjs`, `drive_auth.py` 24): the default is `gemini-3.5-flash-lite`; the old default `gemini-2.5-flash` becomes it on load, save and Konfig-Code import; any other model stays as typed.
- Konfig-Code and toast rules the tests guard (`config-code.test.mjs`, `drive_auth.py` 25): the import ignores whitespace, invisible characters and text around the code, reports an empty, foreign, cut-off or empty-content code, and shows its result below its buttons; toasts show above open modal dialogs (`notify()` moves the container into the modal dialog opened last) and let taps through.
- Sync rules the tests guard (`sync-decision.test.mjs`, `drive_sync.py` with an in-memory Drive that can hold downloads and uploads): the decision table; no download when nothing changed; automatic pull and push without a dialog; no upload before a conflict choice and none over a remote version the dialog did not show; closing the dialog keeps the conflict; the baseline only after success; edits during a sync survive; no pull or conflict dialog over an open dialog; resume at most once a minute; auto-sync off, expired token, 401 and offline handling.
- Deadline rules the tests guard (`drive-timeout.test.mjs` with a signal-aware fetch stub and mocked timers; `drive_sync.py` scenarios 101–111 with `pg.clock`): per-kind deadlines including the body, TIMEOUT and ABORTED codes, the lock frees after a deadline, nothing is applied from a late answer, "Trennen", an account switch and a clear abort as described in invariant 4, a cover timeout ends the pass, and a lost upload answer is adopted.
- Pending-upload rules the tests guard (`sync-decision.test.mjs`; `drive_sync.py` 19, 106, 109, 112–119, 113b–113f): `adopt-own-upload` with or without a baseline, an own upload with equal `updatedAt` adopts the baseline (never a pull), the stamp helpers (one entry per attempt, duplicates kept, cap 5 entries; a confirmed, refused or observed upload drops one entry); an own stamp in the baseline's Drive version neither adopts nor drops an entry, so a confirmed retry downloaded again after the catalog was emptied still asks and the timed-out first attempt, landing later, is never pulled; a lost upload answer followed by an edit uploads the edit without a dialog, also without a baseline; a timed-out upload that lands after a newer push (also after a newer upload's lost answer was adopted, or after a confirmed retry of the same snapshot) is never pulled, the newer catalog is uploaded again; a late attempt of the snapshot this device still holds is adopted; the adopt pass does not use up a sync attempt; an emptied local catalog still asks after an adopt; a confirmed retry whose baseline and entry removal cannot be stored (with or without a reload) still never pulls the timed-out attempt that lands after a later edit; the stamps stay out of `catalog.json`, the JSON export and the Konfig-Code and are cleared by "Trennen", an account switch and "Leeren"; a failed stamp write never blocks the upload.
