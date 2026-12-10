// UI strings (issue #24). Every visible text comes from a string catalog (js/i18n/de.js,
// js/i18n/en.js) through t() / tHtml() or the data-i18n* attributes in index.html. DOM-free at
// import, so the modules that use it run in Node tests. Stored data never depends on the
// language: migrateCatalog() and normalizeItem() do not call t().
import de from './de.js';
import en from './en.js';

const CATALOGS = { de, en };
export const LANGUAGES = Object.keys(CATALOGS);
// Node's test runner sets NODE_TEST_CONTEXT: there a missing key throws, the app shows the key.
const STRICT = typeof process !== 'undefined' && Boolean(process.env?.NODE_TEST_CONTEXT);

let language = 'de';
const listeners = new Set();

export function getLanguage() {
  return language;
}

// The language for a stored choice and the browser's languages: a stored 'de' or 'en' wins,
// otherwise English when the first browser language is English, else German. js/i18n/boot.js
// repeats this rule before the page is shown (tests/i18n.test.mjs compares both).
export function detectLanguage(stored, navigatorLanguages = []) {
  if (stored === 'de' || stored === 'en') return stored;
  const first = String(navigatorLanguages?.[0] || '').toLowerCase();
  return first.startsWith('en') ? 'en' : 'de';
}

// The browser's languages, most preferred first ([] outside a browser).
function browserLanguages() {
  const nav = globalThis.navigator;
  if (Array.isArray(nav?.languages) && nav.languages.length) return nav.languages;
  return nav?.language ? [nav.language] : [];
}

// Called once at startup with this device's stored choice (settings.language: 'de' | 'en' | null)
// before anything renders or creates content. A detected language is not stored.
export function initLanguage(stored, navigatorLanguages = browserLanguages()) {
  setLanguage(detectLanguage(stored, navigatorLanguages));
  return language;
}

// Switches the language (only to one with a catalog) and tells the subscribers.
export function setLanguage(lang) {
  if (!CATALOGS[lang] || lang === language) return;
  language = lang;
  for (const cb of [...listeners]) cb(lang);
}

// Returns a function that ends the subscription.
export function onLanguageChange(cb) {
  listeners.add(cb);
  return () => listeners.delete(cb);
}

function lookup(lang, key) {
  const value = CATALOGS[lang]?.[key] ?? CATALOGS.de[key];
  if (value === undefined) {
    if (STRICT) throw new Error(`Missing i18n key: ${key}`);
    return key;
  }
  return value;
}

// A value is a string or plural forms { one, other, ... } picked by params.count.
const pluralRules = new Map(); // language → Intl.PluralRules

function pick(lang, value, params) {
  if (typeof value === 'string') return value;
  if (!pluralRules.has(lang)) pluralRules.set(lang, new Intl.PluralRules(lang));
  const form = pluralRules.get(lang).select(Number(params?.count));
  return value[form] ?? value.other;
}

function interpolate(text, params, escape) {
  if (!params) return text;
  return text.replace(/\{(\w+)\}/g, (match, name) =>
    (Object.prototype.hasOwnProperty.call(params, name) ? escape(String(params[name])) : match));
}

function escapeHtml(str) {
  return str
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function translate(lang, key, params, escape) {
  return interpolate(pick(lang, lookup(lang, key), params), params, escape);
}

// Plain text with {name} placeholders filled from params.
export function t(key, params) {
  return translate(language, key, params, (s) => s);
}

// Trusted static markup (keys ending in .html); the params are HTML-escaped.
export function tHtml(key, params) {
  return translate(language, key, params, escapeHtml);
}

// Static texts in index.html: data-i18n (text), data-i18n-html (markup) and data-i18n-<attr>
// for attributes. Never touches field values, checkboxes or the selected option.
const ATTRIBUTES = ['placeholder', 'title', 'aria-label', 'alt', 'content', 'data-prompt'];

export function applyTranslations(root = document) {
  for (const el of root.querySelectorAll('[data-i18n]')) el.textContent = t(el.getAttribute('data-i18n'));
  for (const el of root.querySelectorAll('[data-i18n-html]')) el.innerHTML = tHtml(el.getAttribute('data-i18n-html'));
  for (const attr of ATTRIBUTES) {
    for (const el of root.querySelectorAll(`[data-i18n-${attr}]`)) {
      el.setAttribute(attr, t(el.getAttribute(`data-i18n-${attr}`)));
    }
  }
  if (root.documentElement) root.documentElement.lang = language;
}

// Dates in the language's locale: de-DE for German (fixed), for English the browser's first
// English locale (en-GB shows day/month, en-US month/day), else 'en'.
function locale() {
  if (language === 'de') return 'de-DE';
  return browserLanguages().find((l) => /^en\b/i.test(l)) || 'en';
}

export function formatDateTime(value) {
  return new Date(value).toLocaleString(locale());
}

export function formatDate(value) {
  return new Date(value).toLocaleDateString(locale());
}

// Display labels of stored values. Explicit key maps: no key is built from data. (Groupings are
// labeled only in index.html.)
const FORMAT_KEYS = { Vinyl: 'format.vinyl', CD: 'format.cd', Kassette: 'format.cassette', Sonstiges: 'format.other' };
const SORT_FIELD_KEYS = {
  artist: 'sortField.artist',
  title: 'sortField.title',
  year: 'sortField.year',
  genre: 'sortField.genre',
  format: 'sortField.format',
  addedAt: 'sortField.addedAt',
  rating: 'sortField.rating'
};
const BUILTIN_SORTING_KEYS = {
  'builtin-shelf': ['sorting.shelf.name', 'sorting.shelf.description'],
  'builtin-artist': ['sorting.artist.name', 'sorting.artist.description'],
  'builtin-genre-year': ['sorting.genreYear.name', 'sorting.genreYear.description'],
  'builtin-recent': ['sorting.recent.name', 'sorting.recent.description']
};

// The photo recognition's confidence: the prompt asks for high | medium | low; older prompts asked
// for hoch | mittel | niedrig. Anything else (or nothing) shows as medium.
const CONFIDENCE_KEYS = {
  high: 'media.confidence.high',
  hoch: 'media.confidence.high',
  medium: 'media.confidence.medium',
  mittel: 'media.confidence.medium',
  low: 'media.confidence.low',
  niedrig: 'media.confidence.low'
};

export function confidenceLabel(value) {
  const word = String(value ?? '').trim().toLowerCase();
  return t(Object.hasOwn(CONFIDENCE_KEYS, word) ? CONFIDENCE_KEYS[word] : 'media.confidence.medium');
}

// A format value ('Vinyl' | 'CD' | 'Kassette' | 'Sonstiges'); anything else as it is.
export function formatLabel(value) {
  const key = FORMAT_KEYS[value];
  return key ? t(key) : String(value ?? '');
}

export function sortFieldLabel(field) {
  const key = SORT_FIELD_KEYS[field];
  return key ? t(key) : String(field ?? '');
}

// Names and descriptions of builtin sortings are stored in German (getDefaultSortings()) and shown
// in the app language; every other sorting shows what is stored.
export function sortingName(sorting) {
  const keys = sorting?.builtin ? BUILTIN_SORTING_KEYS[sorting.id] : null;
  return keys ? t(keys[0]) : String(sorting?.name ?? '');
}

function criteriaText(lang, criteria) {
  const parts = criteria.map((c) =>
    `${SORT_FIELD_KEYS[c.field] ? translate(lang, SORT_FIELD_KEYS[c.field], null, (s) => s) : c.field} (${c.direction === 'asc' ? '↑' : '↓'})`);
  return translate(lang, 'sorting.rules.description', { criteria: parts.join(' → ') }, (s) => s);
}

// A rule sorting's description generated from its criteria in the app language ("Sorted by …").
export function ruleSortingDescription(criteria) {
  return criteriaText(language, criteria);
}

// Rule sortings store '' as their description (since the English UI): it is generated from the
// criteria in the app language when shown. Older ones stored the generated German text, which is
// recognized and shown the same way. Any other stored description (AI sortings, other texts) is
// shown as stored.
export function sortingDescription(sorting) {
  const keys = sorting?.builtin ? BUILTIN_SORTING_KEYS[sorting.id] : null;
  if (keys) return t(keys[1]);
  const stored = String(sorting?.description ?? '');
  if (sorting?.type === 'rules' && Array.isArray(sorting.criteria) && sorting.criteria.length > 0 &&
      (stored === '' || stored === criteriaText('de', sorting.criteria))) {
    return ruleSortingDescription(sorting.criteria);
  }
  return stored;
}
