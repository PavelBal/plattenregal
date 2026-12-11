// Guards the string catalogs (issue #24): no visible German text outside js/i18n/de.js and
// js/i18n/en.js (whose keys tests/i18n-parity.test.mjs keeps equal), every key used exists and
// every key exists for a use, markup only through .html keys, and the German
// text inline in index.html equals its catalog value.
// The code checks are heuristic: they flag the usual ways text reaches the screen (toasts,
// dialogs, thrown errors, text properties, attributes, markup in literals) and German letters
// anywhere, but cannot see every path. The backstop is the E2E baseline of every visible text
// (tests/e2e/i18n.py) and, with English, its "no German left" walk.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import de from '../js/i18n/de.js';
import { t, tHtml } from '../js/i18n/i18n.js';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CATALOG_FILES = new Set(['js/i18n/de.js', 'js/i18n/en.js']);
const GERMAN_CHARS = /[äöüßÄÖÜ„“…]/;
const LETTER = /\p{L}/u;
const KEY_LIKE = /^[a-z][A-Za-z]*(\.[A-Za-z0-9]+)+$/;

// Literals that may stay in the code, each with its reason.
const JS_ALLOWED = new Set([
  // Builtin sortings: German canonical names and descriptions stored in the catalog
  // (getDefaultSortings()); shown through sortingName() / sortingDescription().
  'Neuzugänge',
  'Zuletzt hinzugefügte Medien zuerst',
  // Demo collection data (artist name).
  'Christian Löffler',
  // Developer error for a missing key (thrown in tests only).
  'Missing i18n key: '
]);
// Literals that look like keys but are not.
const NOT_KEYS = new Set(['catalog.json']);
// Text in index.html that is the same in every language.
const HTML_TEXT_ALLOWED = new Set([
  'Plattenregal', // brand name
  // The language choice reads the same in every language (Q47: label and options not translated).
  'Sprache / Language', 'Deutsch', 'English',
  // Record grading (stored values of the condition field)
  'M (Mint)', 'NM (Near Mint)', 'VG+ (Very Good+)', 'VG (Very Good)', 'G (Good)'
]);
// Nodes whose content JavaScript renders before they are seen, and again after
// applyTranslations(): they carry no data-i18n key, and their inline German content must equal
// what the code renders first (CLAUDE.md, "UI strings").
const JS_OWNED = new Map([
  ['catalog-stats', () => t('count.media', { count: 0 })], // renderCatalog()
  ['sync-status-label', () => t('sync.local')], // setSyncIndicator()
  ['media-modal-title', () => t('media.titleNew')], // media editor open()
  ['media-cover-preview', () => `<div class="cover-placeholder">${t('media.noCover')}</div>`], // renderPreview()
  ['sort-form-heading', () => t('sortManager.newHeading')], // sort manager resetForm()
  ['genre-filter', () => `<option value="all">${t('filter.allGenres')}</option>`], // renderGenreFilterOptions()
  ['btn-gdrive-connect', () => t('settings.drive.connect')], // settings refreshView()
  ['conflict-reason', () => tHtml('conflict.remoteChanged.html')] // renderConflictTexts()
]);
const HTML_ATTR_ALLOWED = new Set([
  '123456789-xxxx.apps.googleusercontent.com', // example Client ID
  'AIzaSy…' // the start of every Gemini API key
]);

function jsFiles(dir = 'js') {
  const out = [];
  for (const e of fs.readdirSync(path.join(REPO_ROOT, dir), { withFileTypes: true })) {
    const rel = `${dir}/${e.name}`;
    if (e.isDirectory()) out.push(...jsFiles(rel));
    else if (e.name.endsWith('.js')) out.push(rel);
  }
  return out.sort();
}

const read = (rel) => fs.readFileSync(path.join(REPO_ROOT, rel), 'utf8');

// A small JavaScript scanner: string and template literals (with their position), comments
// skipped, regular expression literals told apart from divisions.
const REGEX_KEYWORDS = new Set(['return', 'typeof', 'case', 'in', 'of', 'delete', 'void', 'throw', 'new', 'else', 'do']);

function scanJs(src) {
  const literals = [];
  let i = 0;
  let prev = ''; // last significant code character
  let prevWord = '';

  function readQuoted(q) {
    const start = i;
    i++;
    while (i < src.length && src[i] !== q) i += src[i] === '\\' ? 2 : 1;
    i++;
    const raw = src.slice(start, i);
    literals.push({ kind: 'string', value: Function(`return ${raw}`)(), start, end: i });
  }

  function readTemplate() {
    const start = i;
    const parts = [''];
    i++;
    while (i < src.length && src[i] !== '`') {
      if (src[i] === '\\') {
        parts[parts.length - 1] += src.slice(i, i + 2);
        i += 2;
      } else if (src[i] === '$' && src[i + 1] === '{') {
        i += 2;
        readCode(true);
        parts.push('');
      } else {
        parts[parts.length - 1] += src[i++];
      }
    }
    i++;
    literals.push({ kind: 'template', parts, start, end: i });
  }

  function readRegex() {
    i++;
    let inClass = false;
    while (i < src.length) {
      const c = src[i];
      if (c === '\\') { i += 2; continue; }
      if (c === '[') inClass = true;
      else if (c === ']') inClass = false;
      else if (c === '/' && !inClass) break;
      i++;
    }
    i++;
    while (/[a-z]/i.test(src[i] || '')) i++;
  }

  // Code up to the end, or (inTemplate) up to the brace that closes a ${…}.
  function readCode(inTemplate) {
    let depth = 0;
    while (i < src.length) {
      const c = src[i];
      if (c === '/' && src[i + 1] === '/') {
        while (i < src.length && src[i] !== '\n') i++;
      } else if (c === '/' && src[i + 1] === '*') {
        i = src.indexOf('*/', i + 2) + 2;
      } else if (c === "'" || c === '"') {
        readQuoted(c);
        prev = 'a';
      } else if (c === '`') {
        readTemplate();
        prev = 'a';
      } else if (c === '/') {
        if (/[\w$)\]]/.test(prev) && !REGEX_KEYWORDS.has(prevWord)) {
          i++;
          prev = '/';
        } else {
          readRegex();
          prev = 'a';
        }
        prevWord = '';
      } else {
        if (c === '{') depth++;
        if (c === '}') {
          if (inTemplate && depth === 0) {
            i++;
            return;
          }
          depth--;
        }
        if (/\s/.test(c)) {
          i++;
          continue;
        }
        if (/[\w$]/.test(c)) {
          const m = /^[\w$]+/.exec(src.slice(i));
          prevWord = m[0];
          prev = 'a';
          i += m[0].length;
          continue;
        }
        prev = c;
        prevWord = '';
        i++;
      }
    }
  }

  readCode(false);
  return literals;
}

// The call a literal is the first argument of (t, tHtml, notify, …), or null.
function enclosingCall(src, start) {
  let depth = 0;
  for (let j = start - 1; j >= 0; j--) {
    const c = src[j];
    if (c === ')' || c === ']' || c === '}') depth++;
    else if (c === '[' || c === '{') {
      if (depth === 0) return null;
      depth--;
    } else if (c === '(') {
      if (depth === 0) {
        const m = /([\w$.]+)\s*$/.exec(src.slice(0, j));
        return m ? m[1] : null;
      }
      depth--;
    } else if (c === ',' && depth === 0) return null;
    else if (c === ';' && depth === 0) return null;
  }
  return null;
}

function allJsLiterals() {
  const out = [];
  for (const file of jsFiles()) {
    if (CATALOG_FILES.has(file)) continue;
    const src = read(file);
    for (const lit of scanJs(src)) out.push({ ...lit, file, src });
  }
  return out;
}

const literalText = (lit) => (lit.kind === 'string' ? lit.value : lit.parts.join('\u0000'));
const where = (lit) => `${lit.file}:${lit.src.slice(0, lit.start).split('\n').length}`;

test('the scanner finds strings, templates and regular expressions', () => {
  const lits = scanJs("const a = 'x'; // 'no'\nconst b = `a ${t('k.x')} b`; /* \"no\" */ return /[ä']/.test(c) ? 1 / 2 : \"y\";");
  assert.deepEqual(lits.map(literalText), ['x', 'k.x', 'a \u0000 b', 'y']);
});

test('no German text in the code outside the string catalog', () => {
  const found = [];
  for (const lit of allJsLiterals()) {
    const text = literalText(lit);
    const staticText = text.replace(/\u0000/g, '');
    if (GERMAN_CHARS.test(staticText) && !JS_ALLOWED.has(staticText) && !(lit.parts || []).some((p) => JS_ALLOWED.has(p))) {
      found.push(`${where(lit)} ${JSON.stringify(text)}`);
    }
  }
  assert.deepEqual(found, []);
});

// The statement before a literal, back to the last ; { or }.
function statementBefore(src, start) {
  let j = start - 1;
  while (j >= 0 && !';{}'.includes(src[j])) j--;
  return src.slice(j + 1, start);
}

test('no literal text in toasts, dialogs, thrown errors, text properties, attributes or markup', () => {
  const found = [];
  for (const lit of allJsLiterals()) {
    const text = literalText(lit);
    const before = lit.src.slice(Math.max(0, lit.start - 60), lit.start);
    const letters = LETTER.test(text.replace(/\u0000/g, ''));
    const call = enclosingCall(lit.src, lit.start);
    if (letters && ['notify', 'confirm', 'prompt'].includes(call)) found.push(`${where(lit)} ${call}(): ${text}`);
    if (letters && /\.(textContent|placeholder|title)\s*=\s*$/.test(before)) found.push(`${where(lit)} text property: ${text}`);
    if (letters && !text.includes('<') && /\.innerHTML\s*\+?=\s*$/.test(before)) found.push(`${where(lit)} innerHTML text: ${text}`);
    // A branch of a condition assigned to a text property: el.textContent = c ? 'A' : 'B'.
    if (letters && call !== 't' && call !== 'tHtml' &&
        /\.(textContent|placeholder|title|innerHTML)\s*\+?=[^=][^;]*[?:]\s*$/.test(statementBefore(lit.src, lit.start))) {
      found.push(`${where(lit)} text property (condition): ${text}`);
    }
    if (letters && /setAttribute\(\s*['"](title|aria-label|placeholder|alt)['"]\s*,\s*$/.test(before)) {
      found.push(`${where(lit)} setAttribute(): ${text}`);
    }
    if (letters && /new Error\(\s*$/.test(before) && !/^[A-Z_]+$/.test(text) &&
        !(lit.parts || []).some((p) => JS_ALLOWED.has(p))) {
      found.push(`${where(lit)} new Error(): ${text}`);
    }
    // Markup in any literal, template or plain string.
    for (const m of text.matchAll(/>([^<]*)</g)) {
      if (LETTER.test(m[1].replace(/\u0000/g, ''))) found.push(`${where(lit)} markup text: ${m[1]}`);
    }
    for (const m of text.matchAll(/\s(title|alt|placeholder|aria-label)="([^"]*)"/g)) {
      if (LETTER.test(m[2].replace(/\u0000/g, ''))) found.push(`${where(lit)} ${m[1]}: ${m[2]}`);
    }
  }
  assert.deepEqual(found, []);
});

// --- Keys ---

function htmlKeyUses(html) {
  return [...html.matchAll(/\sdata-i18n(-[a-z-]+)?="([^"]+)"/g)].map((m) => ({ attr: `data-i18n${m[1] || ''}`, key: m[2] }));
}

test('the catalog has no duplicate keys and every value is text or plural forms', () => {
  const src = read('js/i18n/de.js');
  const keys = [...src.matchAll(/^ {2}'([^']+)':/gm)].map((m) => m[1]);
  assert.deepEqual(keys.filter((k, idx) => keys.indexOf(k) !== idx), [], 'duplicate keys');
  assert.equal(keys.length, Object.keys(de).length, 'every key on its own line');
  for (const [key, value] of Object.entries(de)) {
    assert.ok(KEY_LIKE.test(key), `key format: ${key}`);
    if (typeof value === 'string') {
      assert.ok(value.length > 0, `empty value: ${key}`);
    } else {
      assert.equal(typeof value.other, 'string', `${key}: plural forms need "other"`);
      for (const [form, text] of Object.entries(value)) {
        assert.ok(['zero', 'one', 'two', 'few', 'many', 'other'].includes(form), `${key}: plural form ${form}`);
        assert.equal(typeof text, 'string', `${key}.${form}`);
      }
    }
  }
});

test('every key used exists, every key is used, markup only through .html keys', () => {
  const html = read('index.html');
  const used = new Set();
  const problems = [];
  for (const lit of allJsLiterals()) {
    if (lit.kind !== 'string') continue;
    const call = enclosingCall(lit.src, lit.start);
    // A key-like literal in the first argument of t()/tHtml() (also in a condition there).
    if ((call === 't' || call === 'tHtml') && KEY_LIKE.test(lit.value)) {
      used.add(lit.value);
      if (!(lit.value in de)) problems.push(`${where(lit)} missing key ${lit.value}`);
      if (call === 't' && lit.value.endsWith('.html')) problems.push(`${where(lit)} t() with markup key ${lit.value}`);
      if (call === 'tHtml' && !lit.value.endsWith('.html')) problems.push(`${where(lit)} tHtml() with text key ${lit.value}`);
      continue;
    }
    if (KEY_LIKE.test(lit.value) && !NOT_KEYS.has(lit.value) && Object.keys(de).some((k) => k.split('.')[0] === lit.value.split('.')[0])) {
      used.add(lit.value);
      if (!(lit.value in de)) problems.push(`${where(lit)} missing key ${lit.value}`);
      if (lit.value.endsWith('.html')) problems.push(`${where(lit)} markup key outside tHtml(): ${lit.value}`);
    }
  }
  for (const { attr, key } of htmlKeyUses(html)) {
    used.add(key);
    if (!(key in de)) problems.push(`index.html ${attr}: missing key ${key}`);
    if ((attr === 'data-i18n-html') !== key.endsWith('.html')) problems.push(`index.html ${attr} with key ${key}`);
  }
  for (const key of Object.keys(de)) if (!used.has(key)) problems.push(`unused key ${key}`);
  assert.deepEqual(problems, []);
});

test('the modules that shape stored data do not depend on the language', () => {
  for (const file of ['js/schema.js', 'js/core/sync-decision.js', 'js/storage/storage-interface.js']) {
    assert.ok(!/^import[^;]*from\s+'[^']*i18n[^']*'/m.test(read(file)), `${file} must not import the i18n module`);
  }
});

// --- index.html ---

const VOID = new Set(['meta', 'link', 'img', 'input', 'br', 'hr', 'source', 'area', 'col', 'embed', 'param', 'track', 'wbr']);
const TEXT_ATTRS = ['placeholder', 'title', 'aria-label', 'alt', 'data-prompt'];

function decode(s) {
  return s
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
    .replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCodePoint(parseInt(n, 16)))
    .replace(/&(amp|lt|gt|quot|#39|apos|nbsp);/g, (m, name) =>
      ({ amp: '&', lt: '<', gt: '>', quot: '"', '#39': "'", apos: "'", nbsp: ' ' })[name]);
}

// Formatting whitespace (a run with a line break) at the start or end is dropped; other runs of
// HTML whitespace become one space. A no-break space is text, not whitespace.
function normalize(s) {
  return s.replace(/^[ \t\r\n]*\n[ \t\r\n]*/, '').replace(/[ \t\r\n]*\n[ \t\r\n]*$/, '').replace(/[ \t\r\n]+/g, ' ');
}

function attrsOf(raw) {
  const out = new Map();
  for (const m of raw.matchAll(/([^\s=/]+)(?:\s*=\s*"([^"]*)")?/g)) out.set(m[1], m[2] ?? '');
  return out;
}

function scanHtml(html) {
  const elements = []; // { tag, attrs, inner }
  const looseText = []; // text outside translated elements
  const stack = [];
  const tagRe = /<!--[\s\S]*?-->|<![^>]*>|<(\/?)([a-zA-Z][a-zA-Z0-9-]*)((?:[^>"']|"[^"]*"|'[^']*')*)>/g;
  let last = 0;
  let m;
  while ((m = tagRe.exec(html))) {
    const text = html.slice(last, m.index);
    last = tagRe.lastIndex;
    const translated = stack.some((e) => e.attrs.has('data-i18n') || e.attrs.has('data-i18n-html') || JS_OWNED.has(e.attrs.get('id')));
    const inScript = stack.some((e) => e.tag === 'script' || e.tag === 'style');
    if (!translated && !inScript && LETTER.test(text)) looseText.push(normalize(decode(text)).trim());
    if (m[0].startsWith('<!')) continue;
    const [, close, tagName, rawAttrs] = m;
    const tag = tagName.toLowerCase();
    if (close) {
      for (let k = stack.length - 1; k >= 0; k--) {
        if (stack[k].tag !== tag) continue;
        const el = stack[k];
        stack.length = k;
        elements.push({ ...el, inner: html.slice(el.innerStart, m.index) });
        break;
      }
      continue;
    }
    const el = { tag, attrs: attrsOf(rawAttrs), innerStart: tagRe.lastIndex };
    if (VOID.has(tag) || rawAttrs.trim().endsWith('/')) elements.push({ ...el, inner: '' });
    else stack.push(el);
  }
  return { elements, looseText };
}

test('index.html: the inline German text equals the catalog value of its key', () => {
  const { elements } = scanHtml(read('index.html'));
  const problems = [];
  let checked = 0;
  for (const el of elements) {
    const key = el.attrs.get('data-i18n');
    if (key !== undefined) {
      checked++;
      if (el.inner.includes('<')) problems.push(`data-i18n="${key}" on an element with child elements`);
      else if (normalize(decode(el.inner)) !== de[key]) problems.push(`data-i18n="${key}": ${JSON.stringify(normalize(decode(el.inner)))} != ${JSON.stringify(de[key])}`);
    }
    const htmlKey = el.attrs.get('data-i18n-html');
    if (htmlKey !== undefined) {
      checked++;
      if (normalize(el.inner) !== de[htmlKey]) problems.push(`data-i18n-html="${htmlKey}": ${JSON.stringify(normalize(el.inner))} != ${JSON.stringify(de[htmlKey])}`);
    }
    for (const attr of [...TEXT_ATTRS, 'content']) {
      const twin = el.attrs.get(`data-i18n-${attr}`);
      if (twin === undefined) continue;
      checked++;
      if (decode(el.attrs.get(attr) ?? '') !== de[twin]) problems.push(`${attr} of data-i18n-${attr}="${twin}" != ${JSON.stringify(de[twin])}`);
    }
  }
  assert.ok(checked > 150, `checked ${checked} texts`);
  assert.deepEqual(problems, []);
});

test('index.html: content rendered by the code carries no key and starts as the code renders it', () => {
  const { elements } = scanHtml(read('index.html'));
  const problems = [];
  for (const [id, expected] of JS_OWNED) {
    const el = elements.find((e) => e.attrs.get('id') === id);
    if (!el) {
      problems.push(`#${id} not found`);
      continue;
    }
    const keyed = [el, ...elements.filter((e) => e.innerStart > el.innerStart && e.innerStart < el.innerStart + el.inner.length)]
      .some((e) => e.attrs.has('data-i18n') || e.attrs.has('data-i18n-html'));
    if (keyed) problems.push(`#${id} has its content keyed (data-i18n / data-i18n-html)`);
    if (normalize(el.inner) !== expected()) problems.push(`#${id}: ${JSON.stringify(normalize(el.inner))} != ${JSON.stringify(expected())}`);
  }
  assert.deepEqual(problems, []);
});

test('index.html: every text and text attribute is translated', () => {
  const { elements, looseText } = scanHtml(read('index.html'));
  const problems = looseText.filter((text) => !HTML_TEXT_ALLOWED.has(text)).map((text) => `text: ${text}`);
  for (const el of elements) {
    const attrs = el.tag === 'meta' && el.attrs.get('name') === 'description' ? [...TEXT_ATTRS, 'content'] : TEXT_ATTRS;
    for (const attr of attrs) {
      const value = el.attrs.get(attr);
      if (value === undefined || !LETTER.test(value) || HTML_ATTR_ALLOWED.has(decode(value))) continue;
      if (!el.attrs.has(`data-i18n-${attr}`)) problems.push(`<${el.tag}> ${attr}="${value}" without data-i18n-${attr}`);
    }
  }
  assert.deepEqual(problems, []);
});
