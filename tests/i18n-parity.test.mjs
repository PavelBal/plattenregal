// The English catalog matches the German one (issue #24): the same keys in the same order, the
// same {placeholders}, the same plural shape, no empty values, the same markup (tags and links)
// in .html keys, and no German text left over: an English value equal to its German one must be
// listed below with its reason.
import { test } from 'node:test';
import assert from 'node:assert/strict';

import de from '../js/i18n/de.js';
import en from '../js/i18n/en.js';

// Values that are the same in both languages.
const SAME_IN_BOTH = new Set([
  'format.vinyl', 'format.cd', // format names
  'sortField.genre', 'sortField.format', 'media.format', // the same word in both languages
  'sync.offline', // "Offline" is a German word too
  'group.rating', // stars and numbers only
  'sortManager.name', // "Name *"
  'conflict.remote' // "Google Drive:"
]);

const forms = (value) => (typeof value === 'string' ? { '': value } : value);
const placeholders = (text) => [...text.matchAll(/\{(\w+)\}/g)].map((m) => m[1]).sort();
const tags = (html) => [...html.matchAll(/<\/?([a-z]+)[^>]*>/g)].map((m) => m[1]);
const hrefs = (html) => [...html.matchAll(/\shref="([^"]*)"/g)].map((m) => m[1]);
const attrsOf = (html) => [...html.matchAll(/<[a-z]+(\s[^>]*)?>/g)].map((m) => (m[1] || '').replace(/\shref="[^"]*"/, ''));

test('both catalogs have the same keys in the same order', () => {
  assert.deepEqual(Object.keys(en), Object.keys(de));
});

test('every English value has the German placeholders and plural shape, and is not empty', () => {
  const problems = [];
  for (const [key, deValue] of Object.entries(de)) {
    const enValue = en[key];
    if (enValue === undefined) continue; // reported by the key test
    if (typeof deValue !== typeof enValue) {
      problems.push(`${key}: ${typeof deValue} vs ${typeof enValue}`);
      continue;
    }
    const deForms = forms(deValue);
    const enForms = forms(enValue);
    if (Object.keys(deForms).sort().join() !== Object.keys(enForms).sort().join()) {
      problems.push(`${key}: plural forms ${Object.keys(deForms)} vs ${Object.keys(enForms)}`);
      continue;
    }
    for (const form of Object.keys(deForms)) {
      if (!enForms[form].trim()) problems.push(`${key}${form && `.${form}`}: empty`);
      if (placeholders(deForms[form]).join() !== placeholders(enForms[form]).join()) {
        problems.push(`${key}${form && `.${form}`}: placeholders ${placeholders(deForms[form])} vs ${placeholders(enForms[form])}`);
      }
    }
  }
  assert.deepEqual(problems, []);
});

test('.html keys carry the same tags, attributes and links; others carry no markup', () => {
  const problems = [];
  for (const [key, deValue] of Object.entries(de)) {
    if (typeof deValue !== 'string' || typeof en[key] !== 'string') continue;
    if (!key.endsWith('.html')) {
      if (/<[a-z/]/i.test(en[key])) problems.push(`${key}: markup outside a .html key`);
      continue;
    }
    if (tags(deValue).join() !== tags(en[key]).join()) problems.push(`${key}: tags ${tags(deValue)} vs ${tags(en[key])}`);
    if (hrefs(deValue).join() !== hrefs(en[key]).join()) problems.push(`${key}: links differ`);
    if (attrsOf(deValue).join('|') !== attrsOf(en[key]).join('|')) problems.push(`${key}: attributes differ`);
  }
  assert.deepEqual(problems, []);
});

// The prompts ask for the same JSON in both languages: the same field names and the same quoted
// values (format values, confidence words, the test answer).
test('Gemini prompts ask for the same JSON fields and values in both languages', () => {
  const fields = (text) => [...text.matchAll(/"(\w+)":/g)].map((m) => m[1]).sort();
  const enums = (text) => [...text.matchAll(/"([^"]*)"(?=\s*\|)|(?<=\|\s*)"([^"]*)"/g)].map((m) => m[1] ?? m[2]).sort();
  const keys = Object.keys(de).filter((key) => key.startsWith('gemini.prompt.'));
  assert.ok(keys.length >= 4);
  for (const key of keys) {
    assert.deepEqual(fields(en[key]), fields(de[key]), `${key}: JSON fields`);
    assert.deepEqual(enums(en[key]), enums(de[key]), `${key}: enum values`);
  }
  assert.deepEqual(enums(de['gemini.prompt.cover']), ['CD', 'Kassette', 'Sonstiges', 'Vinyl', 'high', 'low', 'medium']);
});

test('no English value is left in German', () => {
  const same = Object.keys(de).filter((key) => JSON.stringify(de[key]) === JSON.stringify(en[key]));
  assert.deepEqual(same.filter((key) => !SAME_IN_BOTH.has(key)), [], 'equal values not listed in SAME_IN_BOTH');
  assert.deepEqual([...SAME_IN_BOTH].filter((key) => !same.includes(key)), [], 'listed in SAME_IN_BOTH but translated');
  // German letters and the German opening quote (English “…” shares the German closing one).
  const german = /[äöüßÄÖÜ„]|\b(und|oder|nicht|der|die|das|mit|für|auf|ist|bitte|Medien|Fach|Regal)\b/;
  const leftovers = [];
  for (const [key, value] of Object.entries(en)) {
    for (const text of Object.values(forms(value))) {
      if (german.test(text.replace(/<a [^>]*>/g, ''))) leftovers.push(`${key}: ${text.slice(0, 80)}`);
    }
  }
  assert.deepEqual(leftovers, []);
});
