// Characterization of the Markdown export (issue #24): heading, meta lines, table header, group
// titles and subtitles and the escaping stay exactly as they are.
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { applySorting } from '../js/core/sorting-engine.js';
import { createDemoCatalog, normalizeItem } from '../js/schema.js';
import { buildMarkdown } from '../js/services/export-service.js';
import { t } from '../js/i18n/i18n.js';

// Local midday: formatDate() uses the local time zone, so the date is 10.12.2026 in every zone.
const DATE = new Date(2026, 11, 10, 12);
const HEAD = '| # | Interpret | Album | Format | Jahr | Genre | Zustand | Notizen |';
const RULE = '|---:|---|---|---|---:|---|---|---|';

function fixture() {
  const catalog = createDemoCatalog(t);
  catalog.items.push(normalizeItem({
    id: 'x1', artist: 'A | B', title: 'Line\nBreak', format: 'Kassette', year: null, genre: 'Punk', notes: 'x|y'
  }));
  return catalog;
}

test('"Mein Regal": sections without subtitle, unplaced items with their hint, escaping', () => {
  const catalog = fixture();
  const md = buildMarkdown(catalog, applySorting(catalog, catalog.sortings[0], catalog.items), 'Mein Regal', DATE);
  assert.equal(md, [
    '# Plattenregal – Musiksammlung',
    '',
    '- **Stand:** 10.12.2026',
    '- **Medien gesamt:** 7',
    '- **Aktive Sortierung:** Mein Regal',
    '',
    '## Fach 1 – Vinyl (Wohnzimmer links)',
    '',
    HEAD,
    RULE,
    '| 1 | Kendrick Lamar | To Pimp a Butterfly | Vinyl | 2015 | Hip-Hop | NM (Near Mint) | 2LP Gatefold Pressung |',
    '| 2 | Ólafur Arnalds | re:member | Vinyl | 2018 | Neoklassik / Ambient | M (Mint) | 180g Pressung, extrem sauberer Klang |',
    '| 3 | Christian Löffler | Mare | Vinyl | 2016 | Electronic | NM (Near Mint) | 2LP inkl. Artwork-Beilage |',
    '| 4 | Miles Davis | Kind of Blue | Vinyl | 1959 | Jazz | NM (Near Mint) | Reissue 180g Mono |',
    '',
    '## Fach 2 – CDs (Sideboard)',
    '',
    HEAD,
    RULE,
    '| 1 | System of a Down | Toxicity | CD | 2001 | Rock / Metal | VG+ (Very Good+) | Erstauflage Jewelcase |',
    '| 2 | Daft Punk | Random Access Memories | CD | 2013 | Electronic | NM (Near Mint) | Digipak mit Booklet |',
    '',
    '## Noch nicht im Regal einsortiert',
    '_Über „Regal bearbeiten“ einem Fach zuweisen_',
    '',
    HEAD,
    RULE,
    '| 1 | A \\| B | Line Break | Kassette | – | Punk | – | x\\|y |',
    ''
  ].join('\n'));
});

test('a filtered grouped view: group subtitles, empty groups left out, total of the whole catalog', () => {
  const catalog = fixture();
  const groups = applySorting(catalog, catalog.sortings[2], catalog.items.slice(0, 3));
  assert.equal(buildMarkdown(catalog, groups, 'Genre & Jahr', DATE), [
    '# Plattenregal – Musiksammlung',
    '',
    '- **Stand:** 10.12.2026',
    '- **Medien gesamt:** 7',
    '- **Aktive Sortierung:** Genre & Jahr',
    '',
    '## Hip-Hop',
    '_1 Medium_',
    '',
    HEAD,
    RULE,
    '| 1 | Kendrick Lamar | To Pimp a Butterfly | Vinyl | 2015 | Hip-Hop | NM (Near Mint) | 2LP Gatefold Pressung |',
    '',
    '## Neoklassik / Ambient',
    '_1 Medium_',
    '',
    HEAD,
    RULE,
    '| 1 | Ólafur Arnalds | re:member | Vinyl | 2018 | Neoklassik / Ambient | M (Mint) | 180g Pressung, extrem sauberer Klang |',
    '',
    '## Rock / Metal',
    '_1 Medium_',
    '',
    HEAD,
    RULE,
    '| 1 | System of a Down | Toxicity | CD | 2001 | Rock / Metal | VG+ (Very Good+) | Erstauflage Jewelcase |',
    ''
  ].join('\n'));
});

test('an ungrouped view: one table under the name and description of the sorting', () => {
  const catalog = fixture();
  const groups = applySorting(catalog, catalog.sortings[1], catalog.items.slice(4, 6));
  assert.equal(buildMarkdown(catalog, groups, 'Interpret A–Z', DATE), [
    '# Plattenregal – Musiksammlung',
    '',
    '- **Stand:** 10.12.2026',
    '- **Medien gesamt:** 7',
    '- **Aktive Sortierung:** Interpret A–Z',
    '',
    '## Interpret A–Z',
    '_Alphabetisch nach Interpret, dann Erscheinungsjahr_',
    '',
    HEAD,
    RULE,
    '| 1 | Daft Punk | Random Access Memories | CD | 2013 | Electronic | NM (Near Mint) | Digipak mit Booklet |',
    '| 2 | Miles Davis | Kind of Blue | Vinyl | 1959 | Jazz | NM (Near Mint) | Reissue 180g Mono |',
    ''
  ].join('\n'));
});
