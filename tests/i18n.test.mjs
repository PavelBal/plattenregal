// The i18n module (issue #24): lookup, placeholders, plural forms, escaping, language state and
// the label helpers.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

import {
  LANGUAGES,
  applyTranslations,
  confidenceLabel,
  detectLanguage,
  formatDate,
  formatDateTime,
  formatLabel,
  getLanguage,
  initLanguage,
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
import en from '../js/i18n/en.js';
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
  // Q58: one item is "1 Medium" everywhere a count has a noun.
  assert.equal(t('header.stats', { count: 1, vinyl: 1, cd: 0 }), '1 Medium (1 Vinyl · 0 CD)');
  assert.equal(t('header.stats', { count: 0, vinyl: 0, cd: 0 }), '0 Medien (0 Vinyl · 0 CD)');
  assert.equal(t('import.confirm', { count: 1 }), '1 Medium importieren und den lokalen Katalog ersetzen?');
  assert.equal(t('import.done', { count: 1 }), '1 Medium importiert.');
  assert.equal(t('import.done', { count: 2 }), '2 Medien importiert.');
  assert.equal(t('ai.status.done', { count: 1 }), '1 Gruppe vorgeschlagen.');
  assert.equal(t('ai.status.done', { count: 3 }), '3 Gruppen vorgeschlagen.');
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
  // Stored '' (rule sortings saved since the English UI): generated in the app language.
  assert.equal(sortingDescription({ type: 'rules', criteria, description: '' }), generated);
  assert.equal(sortingDescription({ type: 'rules', criteria }), generated);
  assert.equal(sortingDescription({ type: 'rules', criteria: [], description: '' }), '');
  assert.equal(sortingDescription({ type: 'ai', description: 'Von ruhig bis laut.' }), 'Von ruhig bis laut.');
  assert.equal(sortingDescription({ type: 'ai', description: '' }), '');
});

// Runs js/i18n/boot.js like the browser does, with the given stored settings and languages.
function runBoot(storedSettings, languages, { storageThrows = false } = {}) {
  const classes = new Set();
  const timers = [];
  const context = {
    localStorage: {
      getItem(key) {
        if (storageThrows) throw new Error('blocked');
        return key === 'plattenregal_settings_v1' ? storedSettings : null;
      }
    },
    navigator: { languages, language: languages?.[0] },
    document: { documentElement: { lang: 'de', classList: { add: (c) => classes.add(c), remove: (c) => classes.delete(c) } } },
    setTimeout: (fn, ms) => timers.push({ fn, ms })
  };
  vm.runInNewContext(fs.readFileSync(new URL('../js/i18n/boot.js', import.meta.url), 'utf8'), context);
  return { lang: context.document.documentElement.lang, pending: classes.has('i18n-pending'), timers, classes };
}

test('boot.js picks the language detectLanguage() picks and hides the page only for English', () => {
  const settings = (language) => JSON.stringify({ theme: 'dark', language });
  const cases = [
    [null, ['de-DE']],
    [null, ['en-GB', 'de']],
    [null, ['en-US']],
    [null, ['EN']],
    [null, ['fr-FR', 'en']],
    [null, ['de-AT', 'en-US']],
    [null, []],
    [settings('en'), ['de-DE']],
    [settings('de'), ['en-US']],
    [settings(null), ['en-GB']],
    [settings('fr'), ['de-DE']],
    [JSON.stringify({ theme: 'light' }), ['en-AU']],
    ['{broken', ['en-US']],
    ['null', ['de-CH']]
  ];
  for (const [raw, langs] of cases) {
    let stored = null;
    try {
      stored = JSON.parse(raw)?.language;
    } catch {
      stored = null;
    }
    const want = detectLanguage(stored, langs);
    const got = runBoot(raw, langs);
    assert.equal(got.lang, want, `${raw} ${langs}`);
    assert.equal(got.pending, want !== 'de', `${raw} ${langs}: page hidden`);
    assert.equal(got.timers.length, want !== 'de' ? 1 : 0);
  }
  // Blocked storage: the browser language decides.
  assert.equal(runBoot(null, ['en-US'], { storageThrows: true }).lang, 'en');
  // The failsafe shows the page after 1.5 s even if main.js never runs.
  const boot = runBoot(null, ['en-US']);
  assert.equal(boot.timers[0].ms, 1500);
  boot.timers[0].fn();
  assert.equal(boot.classes.has('i18n-pending'), false);
});

test('English: catalog, plural forms, labels and dates', () => {
  assert.deepEqual(LANGUAGES, ['de', 'en']);
  const seen = [];
  const stop = onLanguageChange((lang) => seen.push(lang));
  try {
    setLanguage('en');
    assert.equal(getLanguage(), 'en');
    assert.deepEqual(seen, ['en']);
    assert.equal(t('count.media', { count: 1 }), '1 item');
    assert.equal(t('count.media', { count: 4 }), '4 items');
    assert.equal(t('header.stats', { count: 1, vinyl: 1, cd: 0 }), '1 item (1 Vinyl · 0 CD)');
    assert.equal(t('import.confirm', { count: 1 }), 'Import 1 item and replace the local catalog?');
    assert.equal(formatLabel('Kassette'), 'Cassette');
    assert.equal(formatLabel('Sonstiges'), 'Other');
    assert.equal(sortFieldLabel('artist'), 'Artist');
    const [shelf, artist, , recent] = getDefaultSortings();
    assert.equal(sortingName(shelf), 'My Shelf');
    assert.equal(sortingName(recent), 'New arrivals');
    assert.equal(sortingDescription(artist), en['sorting.artist.description']);
    // A custom sorting named like a builtin one stays as stored.
    assert.equal(sortingName({ id: 'sort-1', name: 'Mein Regal', builtin: false }), 'Mein Regal');
    const criteria = [{ field: 'artist', direction: 'asc' }, { field: 'year', direction: 'desc' }];
    const german = 'Sortiert nach Interpret (↑) → Erscheinungsjahr (↓)';
    assert.equal(sortingDescription({ type: 'rules', criteria, description: german }), 'Sorted by Artist (↑) → Release year (↓)');
    assert.equal(sortingDescription({ type: 'rules', criteria, description: '' }), 'Sorted by Artist (↑) → Release year (↓)');
    assert.equal(sortingDescription({ type: 'rules', criteria, description: 'Meine Notiz' }), 'Meine Notiz');
    // An English generated text is not recognized: it is never stored.
    assert.equal(sortingDescription({ type: 'rules', criteria: criteria.slice(0, 1), description: 'Sorted by Year (↑)' }), 'Sorted by Year (↑)');
    assert.equal(tHtml('conflict.remoteChanged.html'), en['conflict.remoteChanged.html']);
  } finally {
    setLanguage('de');
    stop();
  }
  assert.deepEqual(seen, ['en', 'de']);
});

test('English dates use the browser\'s first English locale, German dates de-DE', () => {
  const value = new Date(2026, 11, 1, 10, 30, 5);
  const nav = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  const withLanguages = (languages, fn) => {
    Object.defineProperty(globalThis, 'navigator', { configurable: true, value: { languages, language: languages[0] } });
    try {
      fn();
    } finally {
      Object.defineProperty(globalThis, 'navigator', nav);
    }
  };
  try {
    setLanguage('en');
    withLanguages(['en-GB', 'de'], () => assert.equal(formatDate(value), value.toLocaleDateString('en-GB')));
    withLanguages(['de-DE', 'en-US'], () => assert.equal(formatDate(value), value.toLocaleDateString('en-US')));
    withLanguages(['fr-FR'], () => assert.equal(formatDateTime(value), value.toLocaleString('en')));
    setLanguage('de');
    withLanguages(['en-GB'], () => assert.equal(formatDate(value), '1.12.2026'));
  } finally {
    setLanguage('de');
  }
});

test('initLanguage(): a stored choice, else the browser languages', () => {
  try {
    assert.equal(initLanguage(null, ['en-US']), 'en');
    assert.equal(initLanguage('de', ['en-US']), 'de');
    assert.equal(initLanguage('en', ['de-DE']), 'en');
    assert.equal(initLanguage(null, ['fr-FR']), 'de');
  } finally {
    setLanguage('de');
  }
});

test('confidence labels: new and old answers, anything else as medium', () => {
  const table = [['high', 'hoch', 'high'], ['hoch', 'hoch', 'high'], ['Medium', 'mittel', 'medium'], ['mittel', 'mittel', 'medium'],
    ['low', 'niedrig', 'low'], ['niedrig', 'niedrig', 'low'], ['', 'mittel', 'medium'], [undefined, 'mittel', 'medium'],
    ['sehr hoch', 'mittel', 'medium'], ['constructor', 'mittel', 'medium']];
  try {
    for (const [value, deLabel, enLabel] of table) {
      setLanguage('de');
      assert.equal(confidenceLabel(value), deLabel, `de ${value}`);
      setLanguage('en');
      assert.equal(confidenceLabel(value), enLabel, `en ${value}`);
    }
  } finally {
    setLanguage('de');
  }
});

test('applyTranslations() sets texts, markup, attributes and <html lang>, never field values', () => {
  const el = (attrs) => ({
    attrs: { ...attrs },
    textContent: 'alt',
    innerHTML: 'alt',
    value: 'getippt',
    getAttribute(name) { return this.attrs[name] ?? null; },
    setAttribute(name, v) { this.attrs[name] = v; }
  });
  const text = el({ 'data-i18n': 'common.close' });
  const html = el({ 'data-i18n-html': 'conflict.remoteChanged.html' });
  const input = el({ 'data-i18n-placeholder': 'filter.searchPlaceholder' });
  const all = [text, html, input];
  const root = {
    documentElement: { lang: 'de' },
    querySelectorAll(selector) {
      const attr = selector.slice(1, -1);
      return all.filter((e) => e.attrs[attr] !== undefined);
    }
  };
  try {
    setLanguage('en');
    applyTranslations(root);
    assert.equal(text.textContent, 'Close');
    assert.equal(html.innerHTML, en['conflict.remoteChanged.html']);
    assert.equal(input.attrs.placeholder, en['filter.searchPlaceholder']);
    assert.equal(input.value, 'getippt');
    assert.equal(root.documentElement.lang, 'en');
  } finally {
    setLanguage('de');
  }
});
