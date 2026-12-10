// The i18n module (issue #24): lookup, placeholders, plural forms, escaping, language state and
// the label helpers.
import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  detectLanguage,
  formatDate,
  formatDateTime,
  formatLabel,
  getLanguage,
  onLanguageChange,
  ruleSortingDescription,
  setLanguage,
  sortFieldLabel,
  sortingDescription,
  sortingName,
  t,
  tHtml
} from '../js/i18n/i18n.js';
import de from '../js/i18n/de.js';
import { FORMAT_OPTIONS, SORT_FIELDS, getDefaultSortings } from '../js/schema.js';

test('German is the language until another one is set', () => {
  assert.equal(getLanguage(), 'de');
});

test('t() fills placeholders and leaves unknown ones and JSON braces alone', () => {
  assert.equal(t('media.status.officialChosen', { source: 'iTunes' }), 'Offizielles Cover (iTunes) übernommen.');
  assert.equal(t('media.status.officialChosen'), 'Offizielles Cover ({source}) übernommen.');
  assert.equal(t('gemini.prompt.test'), 'Antworte mit {"ok": true}');
  // A value with $ patterns is inserted as it is.
  assert.equal(t('import.failed', { message: "$& $' $1" }), "Import fehlgeschlagen: $& $' $1");
});

test('t() picks the plural form by count', () => {
  assert.equal(t('count.media', { count: 0 }), '0 Medien');
  assert.equal(t('count.media', { count: 1 }), '1 Medium');
  assert.equal(t('count.media', { count: 2 }), '2 Medien');
  assert.equal(t('conflict.localEmptied', { count: 1 }), 'Der Katalog auf diesem Gerät ist leer, auf Google Drive liegt 1 Medium.');
  assert.equal(t('conflict.localEmptied', { count: 3 }), 'Der Katalog auf diesem Gerät ist leer, auf Google Drive liegen 3 Medien.');
});

test('a missing key throws in tests', () => {
  assert.throws(() => t('no.such.key'), /Missing i18n key: no\.such\.key/);
});

test('tHtml() keeps the markup and escapes the parameters', () => {
  assert.equal(tHtml('conflict.remoteChanged.html'),
    'Die Datei <code>catalog.json</code> auf Google Drive wurde seit dem letzten Abgleich auf einem anderen Gerät verändert.');
  assert.equal(tHtml('import.failed', { message: '<b>"x" & \'y\'</b>' }),
    'Import fehlgeschlagen: &lt;b&gt;&quot;x&quot; &amp; &#39;y&#39;&lt;/b&gt;');
});

test('detectLanguage(): a stored choice wins, else English only for an English first browser language', () => {
  const cases = [
    ['de', ['en-US'], 'de'],
    ['en', ['de-DE'], 'en'],
    [null, ['en-GB', 'de'], 'en'],
    [null, ['EN'], 'en'],
    [null, ['de-DE', 'en'], 'de'],
    [null, ['fr-FR'], 'de'],
    [undefined, [], 'de'],
    ['fr', ['en-US'], 'en'],
    [null, undefined, 'de']
  ];
  for (const [stored, langs, want] of cases) assert.equal(detectLanguage(stored, langs), want, `${stored} ${langs}`);
});

test('setLanguage() accepts only languages with a catalog and tells the subscribers', () => {
  const seen = [];
  const stop = onLanguageChange((lang) => seen.push(lang));
  setLanguage('xx');
  setLanguage('de');
  stop();
  assert.equal(getLanguage(), 'de');
  assert.deepEqual(seen, []);
});

test('dates in the German locale', () => {
  const value = new Date(2026, 11, 1, 10, 30, 5);
  assert.equal(formatDateTime(value), '1.12.2026, 10:30:05');
  assert.equal(formatDate(value), '1.12.2026');
  assert.equal(formatDateTime(value.toISOString()), '1.12.2026, 10:30:05');
});

test('every stored format and sort field has its own label key', () => {
  const keyed = (prefix, label) => Object.entries(de).some(([k, v]) => k.startsWith(prefix) && v === label);
  for (const format of FORMAT_OPTIONS) assert.ok(keyed('format.', formatLabel(format)), `format ${format}`);
  for (const field of SORT_FIELDS) {
    const label = sortFieldLabel(field);
    assert.ok(keyed('sortField.', label) && label !== field, `sort field ${field}`);
  }
  // Unknown values are shown as they are.
  assert.equal(formatLabel('Tonband'), 'Tonband');
  assert.equal(formatLabel(undefined), '');
});

test('builtin sortings show their catalog texts, which equal the stored German ones', () => {
  for (const s of getDefaultSortings()) {
    assert.equal(sortingName(s), s.name);
    assert.equal(sortingDescription(s), s.description);
  }
  // A custom sorting is never translated, even under a builtin name.
  assert.equal(sortingName({ id: 'sort-1', name: 'Mein Regal', builtin: false }), 'Mein Regal');
  assert.equal(sortingDescription({ id: 'builtin-shelf', builtin: false, description: 'Eigene' }), 'Eigene');
});

// Stored rule descriptions are recognized by these exact texts (de.js: "do not reword").
test('the German texts matched against stored rule descriptions stay as they are', () => {
  assert.deepEqual(['artist', 'title', 'year', 'genre', 'format', 'addedAt', 'rating'].map(sortFieldLabel),
    ['Interpret', 'Albumtitel', 'Erscheinungsjahr', 'Genre', 'Format', 'Hinzugefügt am', 'Bewertung']);
  assert.equal(t('sorting.rules.description', { criteria: 'X' }), 'Sortiert nach X');
});

test('rule sorting descriptions: generated ones follow the language, others stay as stored', () => {
  const criteria = [{ field: 'artist', direction: 'asc' }, { field: 'year', direction: 'desc' }];
  const generated = 'Sortiert nach Interpret (↑) → Erscheinungsjahr (↓)';
  assert.equal(ruleSortingDescription(criteria), generated);
  assert.equal(sortingDescription({ type: 'rules', criteria, description: generated }), generated);
  assert.equal(sortingDescription({ type: 'rules', criteria, description: 'Meine Notiz' }), 'Meine Notiz');
  assert.equal(sortingDescription({ type: 'rules', criteria, description: '' }), '');
  assert.equal(sortingDescription({ type: 'ai', description: 'Von ruhig bis laut.' }), 'Von ruhig bis laut.');
  assert.equal(sortingDescription({ type: 'rules', criteria }), '');
});
