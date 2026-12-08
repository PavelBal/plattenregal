// Unit tests for the catalog schema in js/schema.js (issue #10: active sorting per device).
// Run from the repo root: node --test tests/*.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { SCHEMA_VERSION, migrateCatalog, createEmptyCatalog, createDemoCatalog } from '../js/schema.js';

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

test('the schema version is 3', () => {
  assert.equal(SCHEMA_VERSION, 3);
});

test('v2 → v3 drops activeSortingId and keeps updatedAt and revision', () => {
  const migrated = migrateCatalog(structuredClone(V2_CATALOG));
  assert.equal('activeSortingId' in migrated, false);
  assert.equal(migrated.schemaVersion, 3);
  assert.equal(migrated.updatedAt, V2_CATALOG.updatedAt);
  assert.equal(migrated.revision, V2_CATALOG.revision);
  assert.ok(migrated.sortings.some((s) => s.id === 'sort-custom'), 'custom sorting kept');
});

test('a v3 catalog round-trips unchanged', () => {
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
  for (const catalog of [createEmptyCatalog(), createDemoCatalog(), migrateCatalog(null), migrateCatalog([])]) {
    assert.equal('activeSortingId' in catalog, false);
    assert.equal(catalog.schemaVersion, 3);
  }
});
