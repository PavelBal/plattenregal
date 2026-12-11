// Characterization of the sorting engine's groups (issue #24): titles, subtitles, flags and order
// for every kind of sorting, so moving the display strings into the catalog changes nothing.
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { applySorting, convertSortingToShelfSections } from '../js/core/sorting-engine.js';
import { createDemoCatalog, getDefaultSortings, normalizeItem } from '../js/schema.js';
import { t } from '../js/i18n/i18n.js';

// The demo collection plus items for the edge cases: no year, no rating, an empty genre, every
// format, a leading article, an umlaut and a non-letter initial.
function fixture() {
  const catalog = createDemoCatalog(t);
  catalog.items.push(...[
    { id: 'x1', artist: 'The Ärzte', title: 'Jazz ist anders', format: 'CD', year: 2007, genre: 'Punk', rating: 0, addedAt: '2026-01-01T00:00:00.000Z' },
    { id: 'x2', artist: '2Pac', title: 'Me Against the World', format: 'Kassette', year: null, genre: 'Hip-Hop', rating: 3, addedAt: '2026-01-02T00:00:00.000Z' },
    { id: 'x3', artist: 'Die Antwoord', title: 'Ten$ion', format: 'Sonstiges', year: 1999, genre: '', rating: 1, addedAt: '2026-01-03T00:00:00.000Z' },
    { id: 'x4', artist: 'Ólafur', title: 'Living Room Songs', format: 'Vinyl', year: 2011, genre: 'Neoklassik / Ambient', rating: 2, addedAt: '2026-01-04T00:00:00.000Z' }
  ].map(normalizeItem));
  return catalog;
}

// Group IDs of rule groups are not compared: no code reads them.
function shape(groups, { withIds = false } = {}) {
  return groups.map((g) => {
    const out = { title: g.title, subtitle: g.subtitle, items: g.items.map((i) => i.id) };
    if (withIds) out.id = g.id;
    for (const flag of ['hideHeader', 'isShelfSection', 'isUnplaced']) if (g[flag]) out[flag] = true;
    return out;
  });
}

function rules(groupBy, criteria = [{ field: 'artist', direction: 'asc' }]) {
  return { id: 'sort-t', name: 'Test', type: 'rules', description: 'Beschreibung', groupBy, criteria };
}

const n = (count) => `${count} ${count === 1 ? 'Medium' : 'Medien'}`;

test('grouped by genre: genres in collation order, an empty genre is "Sonstiges"', () => {
  const catalog = fixture();
  assert.deepEqual(shape(applySorting(catalog, rules('genre'), catalog.items)), [
    { title: 'Electronic', subtitle: '2 Medien', items: ['demo-4', 'demo-6'] },
    { title: 'Hip-Hop', subtitle: '2 Medien', items: ['x2', 'demo-1'] },
    { title: 'Jazz', subtitle: '1 Medium', items: ['demo-5'] },
    { title: 'Neoklassik / Ambient', subtitle: '2 Medien', items: ['x4', 'demo-3'] },
    { title: 'Punk', subtitle: '1 Medium', items: ['x1'] },
    { title: 'Rock / Metal', subtitle: '1 Medium', items: ['demo-2'] },
    { title: 'Sonstiges', subtitle: '1 Medium', items: ['x3'] }
  ]);
});

test('grouped by format', () => {
  const catalog = fixture();
  assert.deepEqual(shape(applySorting(catalog, rules('format'), catalog.items)), [
    { title: 'CD', subtitle: '3 Medien', items: ['x1', 'demo-6', 'demo-2'] },
    { title: 'Kassette', subtitle: '1 Medium', items: ['x2'] },
    { title: 'Sonstiges', subtitle: '1 Medium', items: ['x3'] },
    { title: 'Vinyl', subtitle: '5 Medien', items: ['demo-4', 'demo-1', 'demo-5', 'x4', 'demo-3'] }
  ]);
});

test('grouped by decade: "Ohne Jahr" last', () => {
  const catalog = fixture();
  assert.deepEqual(shape(applySorting(catalog, rules('decade'), catalog.items)), [
    { title: '1950er', subtitle: '1 Medium', items: ['demo-5'] },
    { title: '1990er', subtitle: '1 Medium', items: ['x3'] },
    { title: '2000er', subtitle: '2 Medien', items: ['x1', 'demo-2'] },
    { title: '2010er', subtitle: '5 Medien', items: ['demo-4', 'demo-6', 'demo-1', 'x4', 'demo-3'] },
    { title: 'Ohne Jahr', subtitle: '1 Medium', items: ['x2'] }
  ]);
});

test('grouped by initial: articles stripped, umlauts kept, other initials under "#"', () => {
  const catalog = fixture();
  assert.deepEqual(shape(applySorting(catalog, rules('artistLetter'), catalog.items)), [
    { title: '#', subtitle: '3 Medien', items: ['x2', 'x4', 'demo-3'] },
    { title: 'Ä', subtitle: '1 Medium', items: ['x1'] },
    { title: 'A', subtitle: '1 Medium', items: ['x3'] },
    { title: 'C', subtitle: '1 Medium', items: ['demo-4'] },
    { title: 'D', subtitle: '1 Medium', items: ['demo-6'] },
    { title: 'K', subtitle: '1 Medium', items: ['demo-1'] },
    { title: 'M', subtitle: '1 Medium', items: ['demo-5'] },
    { title: 'S', subtitle: '1 Medium', items: ['demo-2'] }
  ]);
});

test('grouped by rating: "Unbewertet" first, then 5 to 1 stars', () => {
  const catalog = fixture();
  assert.deepEqual(shape(applySorting(catalog, rules('rating'), catalog.items)), [
    { title: 'Unbewertet', subtitle: '1 Medium', items: ['x1'] },
    { title: '★★★★★ (5/5)', subtitle: '5 Medien', items: ['demo-6', 'demo-1', 'demo-5', 'demo-3', 'demo-2'] },
    { title: '★★★★ (4/5)', subtitle: '1 Medium', items: ['demo-4'] },
    { title: '★★★ (3/5)', subtitle: '1 Medium', items: ['x2'] },
    { title: '★★ (2/5)', subtitle: '1 Medium', items: ['x4'] },
    { title: '★ (1/5)', subtitle: '1 Medium', items: ['x3'] }
  ]);
});

test('grouped by rating with only some ratings present keeps the same order', () => {
  const catalog = fixture();
  const some = catalog.items.filter((i) => ['x1', 'x3', 'demo-4'].includes(i.id));
  assert.deepEqual(shape(applySorting(catalog, rules('rating'), some)).map((g) => g.title),
    ['Unbewertet', '★★★★ (4/5)', '★ (1/5)']);
});

test('no grouping: one group without header, named after the sorting', () => {
  const catalog = fixture();
  assert.deepEqual(shape(applySorting(catalog, rules('none'), catalog.items), { withIds: true }), [
    {
      id: 'all',
      title: 'Test',
      subtitle: 'Sortiert nach Interpret (↑)', // generated from the criteria; the stored text is not shown
      hideHeader: true,
      items: ['x2', 'x3', 'x1', 'demo-4', 'demo-6', 'demo-1', 'demo-5', 'x4', 'demo-3', 'demo-2']
    }
  ]);
});

test('builtin sortings: names, descriptions and groups', () => {
  const catalog = fixture();
  const byId = Object.fromEntries(getDefaultSortings().map((s) => [s.id, s]));
  assert.deepEqual(getDefaultSortings().map((s) => [s.id, s.name, s.description]), [
    ['builtin-shelf', 'Mein Regal', 'Physische Anordnung genau wie in deinem Regal'],
    ['builtin-artist', 'Interpret A–Z', 'Alphabetisch nach Interpret, dann Erscheinungsjahr'],
    ['builtin-genre-year', 'Genre & Jahr', 'Gruppiert nach Genre, innerhalb chronologisch'],
    ['builtin-recent', 'Neuzugänge', 'Zuletzt hinzugefügte Medien zuerst']
  ]);
  assert.deepEqual(shape(applySorting(catalog, byId['builtin-artist'], catalog.items)), [
    {
      title: 'Interpret A–Z',
      subtitle: 'Alphabetisch nach Interpret, dann Erscheinungsjahr',
      hideHeader: true,
      items: ['x2', 'x3', 'x1', 'demo-4', 'demo-6', 'demo-1', 'demo-5', 'x4', 'demo-3', 'demo-2']
    }
  ]);
  assert.deepEqual(shape(applySorting(catalog, byId['builtin-genre-year'], catalog.items)).map((g) => [g.title, g.subtitle]), [
    ['Electronic', '2 Medien'], ['Hip-Hop', '2 Medien'], ['Jazz', '1 Medium'], ['Neoklassik / Ambient', '2 Medien'],
    ['Punk', '1 Medium'], ['Rock / Metal', '1 Medium'], ['Sonstiges', '1 Medium']
  ]);
  assert.deepEqual(shape(applySorting(catalog, byId['builtin-recent'], catalog.items))[0].items,
    ['demo-6', 'demo-5', 'demo-4', 'demo-3', 'demo-2', 'demo-1', 'x4', 'x3', 'x2', 'x1']);
});

test('shelf: every section with its count, then the unplaced items', () => {
  const catalog = fixture();
  catalog.shelf.sections.push({ id: 'sec-3', name: 'Fach 3 – leer', itemIds: [] });
  const shelf = catalog.sortings.find((s) => s.id === 'builtin-shelf');
  assert.deepEqual(shape(applySorting(catalog, shelf, catalog.items), { withIds: true }), [
    { id: 'sec-1', title: 'Fach 1 – Vinyl (Wohnzimmer links)', subtitle: '4 Medien', isShelfSection: true, items: ['demo-1', 'demo-3', 'demo-4', 'demo-5'] },
    { id: 'sec-2', title: 'Fach 2 – CDs (Sideboard)', subtitle: '2 Medien', isShelfSection: true, items: ['demo-2', 'demo-6'] },
    { id: 'sec-3', title: 'Fach 3 – leer', subtitle: '0 Medien', isShelfSection: true, items: [] },
    {
      id: 'shelf-unplaced',
      title: 'Noch nicht im Regal einsortiert',
      subtitle: 'Über „Regal bearbeiten“ einem Fach zuweisen',
      isUnplaced: true,
      items: ['x1', 'x2', 'x3', 'x4']
    }
  ]);
  // A filter that leaves one item: sections stay, with the filtered counts.
  const filtered = catalog.items.filter((i) => i.id === 'demo-2');
  assert.deepEqual(shape(applySorting(catalog, shelf, filtered)).map((g) => [g.title, g.subtitle]), [
    ['Fach 1 – Vinyl (Wohnzimmer links)', '0 Medien'], ['Fach 2 – CDs (Sideboard)', '1 Medium'], ['Fach 3 – leer', '0 Medien']
  ]);
});

test('AI snapshot: stored groups, empty groups skipped, newer items last', () => {
  const catalog = fixture();
  const ai = {
    id: 'aisort-1',
    name: 'KI',
    type: 'ai',
    groups: [
      { id: 'g1', title: 'Abend', rationale: 'Ruhig', itemIds: ['demo-3', 'demo-5'] },
      { id: 'g2', title: 'Leer', rationale: '', itemIds: ['gone'] },
      { id: 'g3', title: 'Energie', rationale: '', itemIds: ['demo-2'] }
    ]
  };
  assert.deepEqual(shape(applySorting(catalog, ai, catalog.items), { withIds: true }), [
    { id: 'g1', title: 'Abend', subtitle: 'Ruhig', items: ['demo-3', 'demo-5'] },
    { id: 'g3', title: 'Energie', subtitle: '', items: ['demo-2'] },
    {
      id: 'ai-unplaced',
      title: 'Neu hinzugefügt (nicht in dieser KI-Sortierung)',
      subtitle: 'Nach dem Erstellen dieser Sortierung hinzugefügt',
      isUnplaced: true,
      items: ['demo-1', 'demo-4', 'demo-6', 'x1', 'x2', 'x3', 'x4']
    }
  ]);
});

test('counts use "Medium" for one and "Medien" otherwise', () => {
  const catalog = createDemoCatalog(t);
  catalog.items = catalog.items.slice(0, 1);
  const groups = applySorting(catalog, rules('format'), catalog.items);
  assert.equal(groups[0].subtitle, n(1));
});

test('convertSortingToShelfSections: group titles become section names', () => {
  const catalog = fixture();
  const sections = convertSortingToShelfSections(catalog, rules('decade'));
  assert.deepEqual(sections.map((s) => [s.name, s.itemIds]), [
    ['1950er', ['demo-5']],
    ['1990er', ['x3']],
    ['2000er', ['x1', 'demo-2']],
    ['2010er', ['demo-4', 'demo-6', 'demo-1', 'x4', 'demo-3']],
    ['Ohne Jahr', ['x2']]
  ]);
  for (const [idx, s] of sections.entries()) assert.match(s.id, new RegExp(`^sec${idx + 1}-`));

  const rating = convertSortingToShelfSections(catalog, rules('rating'));
  assert.deepEqual(rating.map((s) => s.name), ['Unbewertet', '★★★★★ (5/5)', '★★★★ (4/5)', '★★★ (3/5)', '★★ (2/5)', '★ (1/5)']);
});

test('convertSortingToShelfSections: an ungrouped sorting becomes one section, an empty catalog "Fach 1"', () => {
  const catalog = fixture();
  const one = convertSortingToShelfSections(catalog, rules('none'));
  assert.equal(one.length, 1);
  assert.equal(one[0].name, 'Fach 1 – Test');
  assert.equal(one[0].itemIds.length, catalog.items.length);

  const ai = { id: 'temp-ai', name: 'KI', type: 'ai', groups: [{ id: 'g1', title: 'Abend', itemIds: ['demo-3'] }] };
  assert.deepEqual(convertSortingToShelfSections(catalog, ai).map((s) => s.name),
    ['Abend', 'Neu hinzugefügt (nicht in dieser KI-Sortierung)']);

  const empty = createDemoCatalog(t);
  empty.items = [];
  const sections = convertSortingToShelfSections(empty, rules('genre'));
  assert.deepEqual(sections.map((s) => [s.name, s.itemIds]), [['Fach 1', []]]);
  assert.match(sections[0].id, /^sec-/);
});
