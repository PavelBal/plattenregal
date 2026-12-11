// Unit tests for the catalog schema in js/schema.js (issue #10: active sorting per device;
// issue #9: cover version coverUpdatedAt, schema v4).
// Run from the repo root: node --test tests/*.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  SCHEMA_VERSION, migrateCatalog, normalizeItem, createEmptyCatalog, createDemoCatalog, isCoverCurrent, hasOwnCover,
  isCoverPending, isOwnPendingCopy
} from '../js/schema.js';
import { setLanguage, t } from '../js/i18n/i18n.js';

const V2_CATALOG = {
  schemaVersion: 2,
  updatedAt: '2026-12-01T09:59:00.000Z',
  revision: 7,
  items: [
    {
      id: 'l0', artist: 'L Artist', title: 'L Title', format: 'Vinyl',
      addedAt: '2026-11-01T10:00:00.000Z', updatedAt: '2026-11-01T10:00:00.000Z'
    }
  ],
  shelf: { sections: [{ id: 'sec-1', name: 'Fach 1', itemIds: ['l0'] }] },
  sortings: [
    {
      id: 'sort-custom', name: 'Eigene', type: 'rules', builtin: false, description: 'x',
      groupBy: 'none', criteria: [{ field: 'year', direction: 'desc' }]
    }
  ],
  activeSortingId: 'sort-custom'
};

test('the schema version is 4', () => {
  assert.equal(SCHEMA_VERSION, 4);
});

test('v2 → v4 drops activeSortingId and keeps updatedAt and revision', () => {
  const migrated = migrateCatalog(structuredClone(V2_CATALOG));
  assert.equal('activeSortingId' in migrated, false);
  assert.equal(migrated.schemaVersion, 4);
  assert.equal(migrated.updatedAt, V2_CATALOG.updatedAt);
  assert.equal(migrated.revision, V2_CATALOG.revision);
  assert.ok(migrated.sortings.some((s) => s.id === 'sort-custom'), 'custom sorting kept');
});

test('a migrated catalog round-trips unchanged', () => {
  const v3 = migrateCatalog(structuredClone(V2_CATALOG));
  const again = migrateCatalog(JSON.parse(JSON.stringify(v3)));
  assert.deepEqual(again, v3);
});

test('a v3 catalog that still carries activeSortingId (old client, import) loses it', () => {
  const v3 = migrateCatalog(structuredClone(V2_CATALOG));
  const withLegacy = { ...JSON.parse(JSON.stringify(v3)), activeSortingId: 'builtin-artist' };
  assert.deepEqual(migrateCatalog(withLegacy), v3);
});

test('new, demo and fallback catalogs carry no activeSortingId', () => {
  for (const catalog of [createEmptyCatalog(), createDemoCatalog(t), migrateCatalog(null), migrateCatalog([])]) {
    assert.equal('activeSortingId' in catalog, false);
    assert.equal(catalog.schemaVersion, 4);
  }
});

// --- Schema v4: cover version (issue #9) ---

const V3_CATALOG = {
  schemaVersion: 3,
  updatedAt: '2026-12-02T08:00:00.000Z',
  revision: 12,
  items: [
    { id: 'p0', artist: 'A', title: 'Own Photo', format: 'Vinyl', hasLocalCover: true, coverDriveFileId: 'cov-p0' },
    { id: 'p1', artist: 'B', title: 'Official', format: 'CD', coverUrl: 'https://example.com/c.jpg' },
    { id: 'p2', artist: 'C', title: 'None', format: 'Vinyl' }
  ],
  shelf: { sections: [{ id: 'sec-1', name: 'Fach 1', itemIds: ['p0', 'p1', 'p2'] }] },
  sortings: []
};

test('v3 → v4 adds coverUpdatedAt null and keeps updatedAt, revision and cover fields', () => {
  const migrated = migrateCatalog(structuredClone(V3_CATALOG));
  assert.equal(migrated.schemaVersion, 4);
  assert.equal(migrated.updatedAt, V3_CATALOG.updatedAt);
  assert.equal(migrated.revision, V3_CATALOG.revision);
  assert.deepEqual(migrated.items.map((i) => i.coverUpdatedAt), [null, null, null]);
  assert.equal(migrated.items[0].hasLocalCover, true);
  assert.equal(migrated.items[0].coverDriveFileId, 'cov-p0');
  assert.equal(migrated.items[1].coverUrl, 'https://example.com/c.jpg');
  assert.deepEqual(migrated.shelf.sections[0].itemIds, ['p0', 'p1', 'p2']);
});

test('a v4 catalog with cover versions round-trips unchanged', () => {
  const v4 = migrateCatalog(structuredClone(V3_CATALOG));
  v4.items[0].coverUpdatedAt = '2026-12-03T10:00:00.000Z';
  const again = migrateCatalog(JSON.parse(JSON.stringify(v4)));
  assert.deepEqual(again, v4);
  assert.equal(again.items[0].coverUpdatedAt, '2026-12-03T10:00:00.000Z');
});

test('normalizeItem: a missing, empty or non-string coverUpdatedAt becomes null', () => {
  assert.equal(normalizeItem({}).coverUpdatedAt, null);
  assert.equal(normalizeItem({ coverUpdatedAt: '' }).coverUpdatedAt, null);
  assert.equal(normalizeItem({ coverUpdatedAt: 42 }).coverUpdatedAt, null);
  assert.equal(normalizeItem({ coverUpdatedAt: null }).coverUpdatedAt, null);
  assert.equal(normalizeItem({ coverUpdatedAt: '2026-12-03T10:00:00.000Z' }).coverUpdatedAt, '2026-12-03T10:00:00.000Z');
  assert.equal(normalizeItem({ coverUpdatedAt: ' 2026-12-03T10:00:00.000Z\n' }).coverUpdatedAt, '2026-12-03T10:00:00.000Z');
  assert.equal(normalizeItem({ coverUpdatedAt: '   ' }).coverUpdatedAt, null);
});

test('new and demo catalogs carry coverUpdatedAt null on every item', () => {
  for (const item of createDemoCatalog(t).items) assert.equal(item.coverUpdatedAt, null);
});

test('isCoverCurrent: truth table of item version against cached version', () => {
  const V1 = '2026-12-03T10:00:00.000Z';
  const V2 = '2026-12-05T10:00:00.000Z';
  const rows = [
    // [item.coverUpdatedAt, cached version, current?]
    [undefined, null, true],   // legacy item (field missing) and legacy cache entry (no header)
    [undefined, undefined, true],
    [null, null, true],        // migrated v3 item, legacy cache entry
    [null, undefined, true],
    [null, V1, false],         // field dropped by an old client: one re-download
    [V1, null, false],         // legacy cache entry, photo changed since: download
    [V1, undefined, false],
    [V1, V1, true],            // unchanged photo: no download
    [V2, V1, false],           // replaced on another device: download
    [V1, V2, false]
  ];
  for (const [itemVersion, cachedVersion, expected] of rows) {
    const item = itemVersion === undefined ? {} : { coverUpdatedAt: itemVersion };
    assert.equal(isCoverCurrent(item, cachedVersion), expected, `${itemVersion} vs ${cachedVersion}`);
  }
});

test('hasOwnCover: own photo only without an official cover URL', () => {
  assert.equal(hasOwnCover({ hasLocalCover: true }), true);
  assert.equal(hasOwnCover({ coverDriveFileId: 'cov-1' }), true);
  assert.equal(hasOwnCover({ hasLocalCover: true, coverDriveFileId: 'cov-1' }), true);
  assert.equal(hasOwnCover({}), false);
  assert.equal(hasOwnCover({ hasLocalCover: false, coverDriveFileId: null }), false);
  assert.equal(hasOwnCover({ coverUrl: 'https://example.com/c.jpg', hasLocalCover: true }), false);
});

test('isCoverPending: an own photo that is not on Drive yet', () => {
  assert.equal(isCoverPending({ hasLocalCover: true }), true);
  assert.equal(isCoverPending({ hasLocalCover: true, coverDriveFileId: null }), true);
  assert.equal(isCoverPending({ hasLocalCover: true, coverDriveFileId: 'cov-1' }), false);
  assert.equal(isCoverPending({ coverDriveFileId: 'cov-1' }), false);
  assert.equal(isCoverPending({}), false);
  assert.equal(isCoverPending({ hasLocalCover: true, coverUrl: 'https://example.com/c.jpg' }), false);
});

test('isOwnPendingCopy: a cached copy is this device\'s pending photo only with a matching or unknown version', () => {
  const V1 = '2026-12-03T10:00:00.000Z';
  const V2 = '2026-12-05T10:00:00.000Z';
  const pending = (version) => ({ hasLocalCover: true, coverDriveFileId: null, coverUpdatedAt: version });
  assert.equal(isOwnPendingCopy(pending(V1), V1), true);    // saved here, not uploaded yet
  assert.equal(isOwnPendingCopy(pending(null), V1), true);  // version dropped by an old client
  assert.equal(isOwnPendingCopy(pending(null), null), true);
  assert.equal(isOwnPendingCopy({ hasLocalCover: true }, null), true); // legacy item
  assert.equal(isOwnPendingCopy(pending(V2), V1), false);   // another device's newer pending photo
  assert.equal(isOwnPendingCopy(pending(V1), null), false); // legacy copy, item has a version
  assert.equal(isOwnPendingCopy({ hasLocalCover: true, coverDriveFileId: 'cov-1', coverUpdatedAt: V1 }, V1), false);
  assert.equal(isOwnPendingCopy({ coverUpdatedAt: null }, null), false);
});

test('migrateCatalog() ignores groupings and sort fields named like object prototype keys', () => {
  const migrated = migrateCatalog({
    items: [],
    sortings: ['constructor', 'toString', '__proto__'].map((name, i) => ({
      id: `sort-${i}`,
      type: 'rules',
      name: 'Proto',
      groupBy: name,
      criteria: [{ field: name, direction: 'asc' }, { field: 'year', direction: 'desc' }]
    })).concat({
      id: 'sort-x', type: 'rules', name: 'Nur Proto', groupBy: 'genre',
      criteria: [{ field: 'constructor' }, { field: '__proto__' }, { field: 'toString' }]
    })
  });
  const custom = migrated.sortings.filter((s) => !s.builtin);
  assert.deepEqual(custom.map((s) => s.groupBy), ['none', 'none', 'none', 'genre']);
  for (const s of custom.slice(0, 3)) assert.deepEqual(s.criteria, [{ field: 'year', direction: 'desc' }]);
  assert.deepEqual(custom[3].criteria, []);
});

// --- Language (issue #24): loading and migrating never depend on it ---

test('migrateCatalog() and normalizeItem() give the same result in German and English', (ctx) => {
  // A fixed clock: the fallback timestamps (items without addedAt/updatedAt, a catalog without
  // updatedAt) must not differ between the two calls. Restored when the test ends.
  ctx.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-12-01T09:30:00.000Z') });
  const t0 = '2026-11-01T10:00:00.000Z';
  const inputs = [
    V2_CATALOG,
    V3_CATALOG,
    // No shelf sections: the fallback sections; empty fields: the item fallbacks.
    { updatedAt: t0, revision: 3, items: [{ id: 'x1', artist: '', title: ' ', genre: '', format: 'Tonband', addedAt: t0, updatedAt: t0 },
      { id: 'x2', artist: 'B', title: 'C', format: 'CD', addedAt: t0, updatedAt: t0 }] },
    // Sections without names, sortings without names, titles or rationales.
    { updatedAt: t0, revision: 1, items: [{ id: 'y1', artist: 'A', title: 'B', addedAt: t0, updatedAt: t0 }],
      shelf: { sections: [{ id: 's1', itemIds: ['y1'] }, { id: 's2', name: '', itemIds: [] }] },
      sortings: [
        { id: 'ai-1', type: 'ai', createdAt: t0, groups: [{ id: 'g1', itemIds: ['y1'] }, { itemIds: [] }] },
        { id: 'r-1', type: 'rules', criteria: [{ field: 'year', direction: 'desc' }] },
        { id: 'r-2', type: 'rules', name: 'Eigene', description: 'Sortiert nach Erscheinungsjahr (↓)', criteria: [] }
      ] },
    [{ id: 'z1', artist: 'Array', title: 'Export', addedAt: t0, updatedAt: t0 }]
  ];
  try {
    for (const input of inputs) {
      setLanguage('de');
      const german = migrateCatalog(structuredClone(input));
      setLanguage('en');
      const english = migrateCatalog(structuredClone(input));
      assert.deepEqual(english, german);
    }
    const raw = { id: 'n1', artist: '', title: '', genre: '', addedAt: t0, updatedAt: t0 };
    setLanguage('de');
    const german = normalizeItem(raw);
    setLanguage('en');
    assert.deepEqual(normalizeItem(raw), german);
    assert.deepEqual([german.artist, german.title, german.genre], ['Unbekannter Interpret', 'Unbekanntes Album', 'Sonstiges']);
    const emptyEn = migrateCatalog(null);
    setLanguage('de');
    const emptyDe = migrateCatalog(null);
    assert.deepEqual(emptyEn, emptyDe);
    assert.deepEqual(emptyDe.shelf.sections.map((s) => s.name), ['Fach 1 – Vinyl', 'Fach 2 – CDs']);
    assert.deepEqual(createEmptyCatalog().shelf.sections.map((s) => s.name), ['Fach 1 – Vinyl', 'Fach 2 – CDs']);
  } finally {
    setLanguage('de');
  }
});

test('the demo collection is created in the app language and otherwise the same', () => {
  try {
    setLanguage('de');
    const german = createDemoCatalog(t);
    setLanguage('en');
    const english = createDemoCatalog(t);
    // German: the texts the demo always had.
    assert.deepEqual(german.shelf.sections.map((s) => s.name), ['Fach 1 – Vinyl (Wohnzimmer links)', 'Fach 2 – CDs (Sideboard)']);
    assert.deepEqual(german.items.map((i) => i.notes), ['2LP Gatefold Pressung', 'Erstauflage Jewelcase',
      '180g Pressung, extrem sauberer Klang', '2LP inkl. Artwork-Beilage', 'Reissue 180g Mono', 'Digipak mit Booklet']);
    assert.deepEqual(german.items.map((i) => i.tags), [['Favorit', 'Abend'], ['Klassiker', 'Energie'], ['Entspannung', 'Fokus'],
      ['Abend', 'Atmosphäre'], ['Klassiker', 'Abend'], ['Favorit']]);
    assert.equal(german.items[2].genre, 'Neoklassik / Ambient');
    // English.
    assert.deepEqual(english.shelf.sections.map((s) => s.name), ['Section 1 – Vinyl (living room, left)', 'Section 2 – CDs (sideboard)']);
    assert.deepEqual(english.items.map((i) => i.tags), [['Favorite', 'Evening'], ['Classic', 'Energy'], ['Relaxation', 'Focus'],
      ['Evening', 'Atmosphere'], ['Classic', 'Evening'], ['Favorite']]);
    assert.equal(english.items[2].genre, 'Neoclassical / Ambient');
    // Everything else is equal.
    const strip = (c) => ({
      ...c,
      updatedAt: null,
      items: c.items.map((i) => ({ ...i, notes: null, tags: null, genre: i.id === 'demo-3' ? null : i.genre, addedAt: null, updatedAt: null })),
      shelf: { sections: c.shelf.sections.map((s) => ({ ...s, name: null })) }
    });
    assert.deepEqual(strip(english), strip(german));
  } finally {
    setLanguage('de');
  }
});
