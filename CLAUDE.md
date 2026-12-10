# CLAUDE.md – Plattenregal

Zero-build PWA (HTML, CSS, ES modules) for cataloging vinyl, CDs, cassettes and other media. Served statically by GitHub Pages from the repo root of `main`. The UI language is German; keep new UI strings German.

## Invariants (never break)

1. **No build step.** No bundler, no `package.json`, no transpiling, no CSS/JS CDNs (the only external script is Google Identity Services in `index.html`). Everything must run as-is from GitHub Pages. `.nojekyll` keeps Pages from running Jekyll.
2. **Secrets stay local.** `googleClientId` and `geminiApiKey` live only in `localStorage` (`plattenregal_settings_v1`), the Drive access token only in `localStorage` (`plattenregal_gdrive_token`), the Google account email only as `driveAccountHint` in the settings. None of them may enter the catalog object, `catalog.json` on Drive, JSON exports or Git; the token and the account email also stay out of the Konfig-Code.
3. **Service worker.** When adding, renaming or removing any app file, update `APP_SHELL` in `sw.js` and bump `CACHE_NAME` (`plattenregal-shell-vN`). Other caches must not use the `plattenregal-shell-` prefix, because `activate` deletes those.
4. **Offline first.** Every change is saved locally first. Google Drive sync is optional and must stay defensive: conflicts are detected via Drive `modifiedTime` and never overwritten silently. `pushCatalog()` compares the remote `modifiedTime` right before the upload with `cached.lastRemoteModifiedTime`: the baseline, or (as `expectedRemoteModifiedTime` from `pushToDrive()`) the remote state the sync or the conflict dialog showed. A missing value counts as a conflict for an existing `catalog.json`. The app never force-pushes; the adapter keeps `force` only as API (unit-tested), and it skips only this comparison, never the trashed-file check.
   - **Deadlines and aborts:** every Drive request has its own deadline, which also covers reading the body (20 s metadata, lookups and folders, 30 s catalog download and upload, 60 s covers; constants at the top of `google-drive-adapter.js`). A missed deadline counts as a network error ("Offline"; a toast only for manual runs) and frees the sync lock; there is no automatic retry and no overall sync deadline. `bumpSyncEpoch()` is the only way to change the epoch and aborts running requests: "Trennen" and an account switch abort all of them, "Lokalen Katalog leeren" only reads (an upload in flight finishes; the epoch check drops its result). Aborted requests show no toast or error badge. A cover upload that misses its deadline ends the sync pass; other cover errors skip that photo (a 404 also forgets the cached covers folder ID and ends the photo loop of that pass, so the next pass looks the folder up once), and the next sync retries it.
5. **Three-way sync.** `syncWithDrive()` in `main.js` compares local `catalog.updatedAt` and the Drive `modifiedTime` with the baseline of the last successful sync (`lastSyncedLocalUpdatedAt`, `lastRemoteModifiedTime`, settings only) and lets `decideSyncAction()` pick pull / push / conflict / no-op. Without a baseline it compares the catalogs: empty local pulls, empty Drive pushes, equal `updatedAt` adopts the baseline, anything else is a conflict. With a baseline, both sides changed and equal `updatedAt` also adopts (an upload that reached Drive while its answer was lost). The baseline is written only after an applied pull, a successful push or an adopted equal state, never before the decision or when the conflict dialog is closed without a choice ("Lokalen Katalog leeren" clears it). An empty local catalog never auto-pushes over a non-empty Drive catalog. Syncs and the conflict dialog's choices run one at a time (`withSyncLock`). Three rules keep later work from being lost:
   - **Rule 1, epochs:** `syncEpoch` changes, only through `bumpSyncEpoch()`, on "Trennen", an account switch and "Lokalen Katalog leeren" (which runs at once and clears the baseline, so the next sync pulls). A sync, push, conflict choice or shown conflict from an older epoch abandons itself and writes nothing (catalog, settings, baseline, success badge).
   - **Rule 2, one gate for pulls:** `commitPull()` is the only place a Drive version replaces the local catalog, for every caller (automatic, manual, conflict choice). It applies only in the decision's epoch, while the local `updatedAt` equals the decision's stamp and no editor dialog (media, shelf, sortings, AI sort) is open. Otherwise it applies nothing and sets `pendingSync` (interactive OR-ed), a fresh sync that runs when no editor is open (an automatic one only with auto-sync on and a valid token). Conflicts wait the same way; Settings and the conflict dialog do not block. A resume never syncs while a dialog is open; it leaves `pendingSync` for the close.
   - **Rule 3, conflict basis:** the dialog stores `{ epoch, localStamp, remoteModifiedTime }`. A choice checks it when it runs under the lock: after an epoch change it does nothing; if the catalog was edited or Drive changed meanwhile it only requests a fresh sync, which asks again with current numbers. "Lokale Version hochladen" uploads only the catalog and over the Drive version the dialog showed; "Drive-Version übernehmen" goes through the Rule 2 gate. A recorded baseline closes any conflict still shown.

## Structure

```text
index.html               App shell + all <dialog> modals (IDs are referenced from js/ui/*)
manifest.webmanifest     PWA manifest (start_url ./index.html, scope ./)
sw.js                    Network-first service worker, app-shell cache
css/styles.css           Dark/light theme, format badges (.badge-*/.pill-* per format)
icons/                   icon.svg, icon-192.png, icon-512.png
js/main.js               State, rendering orchestration, persistence, Drive sync lifecycle
js/schema.js             Schema v4, normalizeItem(), migrateCatalog() (v0–v3 → v4), cover helpers
                         (hasOwnCover, isCoverPending, isCoverCurrent, isOwnPendingCopy), demo data
js/core/sorting-engine.js       applySorting() for shelf / rules / ai; convertSortingToShelfSections()
js/core/sync-decision.js        decideSyncAction(), needsRemoteCatalog(), conflictReason(): pure sync decision
js/storage/storage-interface.js localStorage (catalog, settings) + Cache API for own cover photos
js/storage/google-drive-adapter.js  GIS OAuth token client (drive.file), Drive REST v3, conflict check, request deadlines
js/services/gemini-service.js   Photo → metadata, AI sorting suggestions (default gemini-3.5-flash-lite; the old default gemini-2.5-flash becomes it on load, save and Konfig-Code import)
js/services/cover-service.js    JPEG compression (max 640 px), iTunes search, MusicBrainz/CAA fallback
js/services/export-service.js   JSON export/import, Markdown export of the active view
js/ui/*.js               catalog-view, media-modal, shelf-editor, sort-manager, settings-modal
tests/                   Dev-only tests (*.test.mjs unit, e2e/*.py Playwright). Not in APP_SHELL, but publicly
                         served by Pages: fake tokens, IDs and emails only
```

## Schema v4 (catalog object)

```text
{ schemaVersion: 4, updatedAt: ISO, revision: int,
  items: [Item], shelf: { sections: [{ id, name, itemIds: [id] }] },
  sortings: [Sorting] }

Item: id, artist, title, format ('Vinyl'|'CD'|'Kassette'|'Sonstiges'), year|null, genre,
      subgenres[], label, catalogNumber, condition, rating 0–5, notes, tags[],
      coverUrl (official cover URL), coverDriveFileId|null, hasLocalCover, coverUpdatedAt|null,
      addedAt, updatedAt

Sorting:
  shelf  – builtin 'builtin-shelf' ("Mein Regal"); order comes from shelf.sections
  rules  – groupBy ('none'|'genre'|'format'|'decade'|'artistLetter'|'rating'), criteria[≤3] {field, direction}
  ai     – snapshot: description, prompt, createdAt, groups [{ id, title, rationale, itemIds }]
```

- Builtin sortings (`builtin-*`) are always regenerated by `migrateCatalog()`; only custom sortings are stored as-is.
- Every catalog loaded from localStorage, Drive or a JSON import goes through `migrateCatalog()`. Schema changes need a bumped `SCHEMA_VERSION` and a migration path there.
- `coverUpdatedAt` is the version of the item's own photo: set (ISO) when an own photo is added, replaced or removed, including a switch to an official cover. v3 → v4 adds it as `null` and keeps `updatedAt` and `revision` (nothing is uploaded). A client before v4 drops the field when it pushes; a missing value counts as `null`, which costs at most one re-download per photo.
- Own photos are validated on read (`resolveCoverUrl()` in `main.js`): a cached copy (object URL or Cache API entry) is used while its version equals `coverUpdatedAt` (`isCoverCurrent()`) or it is this device's own pending photo (`isOwnPendingCopy()`: the item has `hasLocalCover` without `coverDriveFileId`, and its version is the copy's or unknown). Otherwise the copy stays visible and the current photo is downloaded (one download per photo version); a successful download replaces the cache entry and the shown images (or fills a card that shows no photo yet). A failed download (offline, expired token, "Trennen", error, timeout) keeps the old copy and is remembered per item, Drive file and version for the session: renders do not retry it; each sync that reaches Drive retries it once, after its decision and apply (`refreshOutdatedCovers()`, which also fetches photos shown in an outdated version). A removed own photo or an official cover shows at once. Reads never delete cache entries. A download is cached and shown only while the catalog still has that photo and the editor is not saving another (`coverWritesInFlight`). `saveCoverBlob()` returns `'saved'`, `'refused'` (its guard said no: the download is dropped) or `'unavailable'` (no Cache API, or it failed: downloads and new photos are shown from memory only, for this session). A new photo that is `'unavailable'` and not on Drive after the save (offline, not connected, upload failed) shows the warning toast "Foto ist nur für diese Sitzung gespeichert und noch nicht auf Google Drive – vor dem Neuladen online synchronisieren." (Q38; warning toasts stay 8.4 s instead of 4.2 s and have their own color and icon). While the session lasts, a sync uploads such a photo from memory (`sessionOnlyCovers`, only while its item is still pending with that version; dropped once uploaded, replaced, removed, its item deleted, or the catalog replaced without it).
- Every sync pass that reaches Drive uploads this device's own pending photos (`uploadMissingLocalCovers()`, copy from the cache or `sessionOnlyCovers`): a push right before the catalog; a no-op, adopted baseline or applied pull with `asEdit`, where a Drive ID set there makes the catalog a real local edit (`stampCatalogEdit()`: new `updatedAt` and revision, no debounced sync) and the loop decides again, so the normal push carries it under a new stamp and a failed push leaves the catalog dirty for the next sync. Such a pass checks its epoch after every await before it writes a badge or toast. While a session-only photo is still not on Drive after a pass, the Q38 warning replaces the pass's success toast; an automatic pass within 3 s of the last such warning (the save's debounced sync) does not repeat it.
- Another device's pending photo (pending item with a version this device's copy does not have) is shown in this device's older copy until that device uploads it; `uploadMissingLocalCovers()` uploads only this device's own pending photos.
- Cache entries are deleted only by the editor (photo removed, item deleted) and by `pruneCoverCache()`, which `commitPull()` starts after an applied pull (fire-and-forget, errors only logged). The prune deletes the copies of items that are gone or have no own photo; each delete checks the current catalog right before it runs, so photos still pending in it stay, and it skips items the editor is saving. "Drive-Version übernehmen" means Drive's state (Q37): a photo this device never uploaded is discarded with its other changes; afterwards the prune and downloads treat its item like any other (dropped item: entry pruned; item with an older Drive photo: that photo is downloaded and replaces the entry).
- Known limits: a photo replaced by a client before v4 is not detected; after "Lokale Version hochladen" the other device's photo may stay on Drive under this device's version; after a JSON import, "Demo-Sammlung laden" or "Lokalen Katalog leeren", cache entries of dropped items stay until the next applied pull; "Drive-Version übernehmen" discards this device's photos that were never uploaded (Q37); a client before v4 that strips `coverUpdatedAt` from another device's pending photo makes this device count its own older copy as its pending photo, which it may then upload.
- An item belongs to at most one shelf section; items in none show as "Noch nicht im Regal einsortiert".
- The active sorting is a per-device view, not catalog data: `settings.activeSortingId` (null = "Mein Regal", also the fallback when the sorting no longer exists). Switching it never touches `updatedAt` and never syncs; saving or deleting a sorting does. "Lokalen Katalog leeren" and "Demo-Sammlung laden" reset it to "Mein Regal"; a JSON import keeps it. v3 dropped the v2 field `activeSortingId`: `main.js` moves this device's stored v2 value into the settings at startup, before any catalog save, and stores the migrated catalog without a new stamp. Pulls and imports ignore the field.

## Storage keys

- localStorage: `plattenregal_catalog_v2` (catalog), `plattenregal_settings_v1` (settings incl. secrets, Drive IDs, sync baseline, `driveAccountHint` (Google account email used as `login_hint`), `activeSortingId` (this device's view), theme, viewMode), `plattenregal_gdrive_token` (OAuth access token + `expiresAt`, kept until expiry so a relaunched PWA stays connected)
- sessionStorage: none. A legacy `plattenregal_gdrive_token` entry from older versions is removed at startup, never adopted.
- Cache API: `plattenregal-covers-v1` (own photos keyed `./_local_covers/<id>.jpg`; header `X-Cover-Version` holds the URI-encoded `coverUpdatedAt` they were saved for, entries without it count as `null`), `plattenregal-shell-vN`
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
- Drive sign-in rules the tests guard (`drive_auth.py`): no `requestAccessToken` call without a user tap; a missing or expired token shows the badge "Neu verbinden" (warn); tapping it reconnects with `prompt: ''` and `login_hint`. Its default fixture has auto-sync off; `AUTO_SYNC` opts in.
- Schema and view rules the tests guard (`schema.test.mjs`, `drive_sync.py` 47–55 and 123): v2 → v3 and v3 → v4 keep `updatedAt`; a sorting switch sends no request; the v2 update keeps this device's view without an upload and survives a failed write; a failed view write never stops a render, a catalog save or a sync; pulls, imports, exports and the Konfig-Code carry no view; "Leeren" and the demo reset it. In `drive_sync.py`, `edit_locally()` is a real catalog edit (an item's notes), because a sorting switch is not one.
- Gemini model rules the tests guard (`gemini-service.test.mjs`, `settings.test.mjs`, `drive_auth.py` 24): the default is `gemini-3.5-flash-lite`; the old default `gemini-2.5-flash` becomes it on load, save and Konfig-Code import; any other model stays as typed.
- Konfig-Code and toast rules the tests guard (`config-code.test.mjs`, `drive_auth.py` 25): the import ignores whitespace, invisible characters and text around the code, reports an empty, foreign, cut-off or empty-content code, and shows its result below its buttons; toasts show above open modal dialogs (`notify()` moves the container into the modal dialog opened last) and let taps through.
- Sync rules the tests guard (`sync-decision.test.mjs`, `drive_sync.py` with an in-memory Drive that can hold downloads and uploads): the decision table; no download when nothing changed; automatic pull and push without a dialog; no upload before a conflict choice and none over a remote version the dialog did not show; closing the dialog keeps the conflict; the baseline only after success; edits during a sync survive; no pull or conflict dialog over an open dialog; resume at most once a minute; auto-sync off, expired token, 401 and offline handling.
- Cover refresh rules the tests guard (`schema.test.mjs` with `isCoverCurrent()` and `isOwnPendingCopy()` truth tables; `cover-cache.test.mjs` with a stubbed `caches`: version header round trip, guards, `saveCoverBlob()` results, a throwing Cache API, `listCoverIds()`; `drive_sync.py` 120–129, 131 and 132, whose fake Drive holds cover files: a download by file ID is kind `cover-download` (holdable, `cover_status` makes it fail), a DELETE `cover-delete`; `release(kind)` answers one kind; `open_page(covers=...)` fills the cover cache before the app starts): a photo replaced elsewhere is downloaded once and cached with its version, one replaced or removed here gets a new version and a save without a photo change keeps it; a removed photo or an official cover leaves no cache entry; unchanged versions download nothing; a v3 catalog with legacy cache entries downloads and uploads nothing; a stripped version re-downloads once; renders share one download; a late download never overwrites the editor's photo or a newer version; a prune skips a photo the editor is saving (`HOLD_CACHE_DELETES` holds `Cache.delete()`); the old photo stays through a download error, an expired token and "Trennen" and is replaced after the next sync; a failing download is not retried by renders, once by each sync, and not before a pull that changes the version; another device's pending photo is never overwritten by an older local copy; pending photos survive a held-back pull, the prune and a reload; after "Drive-Version übernehmen" the pulled state wins (129); without a usable Cache API (`NO_CACHE_API`) downloaded and new photos are still shown, with the session-only warning when the photo is not on Drive either (132b), and the next sync uploads that photo from memory, also when only `put()` fails (132d, 132e with `FAILING_CACHE_PUT`); a skipped upload (`cover_upload_errors` in the fake Drive) shows the warning again and the next sync without an edit uploads and pushes it, a cached one too after a 404 that drops the covers folder ID (132f, 132g); session-only photos are kept when a pull or import keeps the item pending with that version, dropped by another version, the demo, a removal, an official cover, a deletion and "Leeren", and survive "Trennen" (132h, 132i); an idle sync's upload gets a new stamp, so another device reconnecting after "Trennen" asks instead of adopting (132j, two pages on one fake Drive); a failed catalog push after it is retried by the next sync, also after an adopted baseline (132k, `upload_errors`); automatic passes warn again only later than 3 s (132l); "Trennen" or "Leeren" during such an upload leave the old pass without writes (132m).
- Deadline rules the tests guard (`drive-timeout.test.mjs` with a signal-aware fetch stub and mocked timers; `drive_sync.py` scenarios 101–109 with `pg.clock`): per-kind deadlines including the body, TIMEOUT and ABORTED codes, the lock frees after a deadline, nothing is applied from a late answer, "Trennen", an account switch and a clear abort as described in invariant 4, a cover timeout ends the pass, and a lost upload answer is adopted.
