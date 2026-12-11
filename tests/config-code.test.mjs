import { test } from 'node:test';
import assert from 'node:assert/strict';

import { CONFIG_CODE_ERRORS, encodeConfigCode, parseConfigCode } from '../js/ui/settings-modal.js';
import { DEFAULT_GEMINI_MODEL } from '../js/services/gemini-service.js';
import de from '../js/i18n/de.js';

const CONFIG = {
  googleClientId: '123456789012-abcdefghijklmnopqrstuvwxyz012345.apps.googleusercontent.com',
  geminiApiKey: 'AIzaSyFAKE-key_0123456789abcdefghijklm',
  geminiModel: 'gemini-3.6-flash'
};
const CODE = encodeConfigCode(CONFIG);

function ok(raw, expected = CONFIG) {
  const result = parseConfigCode(raw);
  assert.deepEqual(result, { ok: true, config: expected }, `input ${JSON.stringify(raw)}`);
}

function fails(raw, reason) {
  const result = parseConfigCode(raw);
  assert.deepEqual(result, { ok: false, reason }, `input ${JSON.stringify(raw)}`);
  assert.ok(CONFIG_CODE_ERRORS[reason], `message for ${reason}`);
}

test('the code has the known format and is read back unchanged', () => {
  assert.match(CODE, /^PLATTENREGAL_CFG:[A-Za-z0-9+/]+={0,2}$/);
  // Same bytes as the encoding of earlier versions: btoa(unescape(encodeURIComponent(json))).
  const legacy = 'PLATTENREGAL_CFG:' + Buffer.from(JSON.stringify(CONFIG), 'utf8').toString('base64');
  assert.equal(CODE, legacy);
  ok(CODE);
});

test('spaces, line breaks and invisible characters anywhere are ignored', () => {
  const body = CODE.slice('PLATTENREGAL_CFG:'.length);
  const third = Math.floor(body.length / 3);
  const inserted = [' ', '\n', '\r\n', '\t', ' ', ' ', '​', '⁠', '﻿', '­'];
  for (const ch of inserted) {
    ok(`PLATTENREGAL_${ch}CFG:${ch}${body.slice(0, third)}${ch}${body.slice(third, 2 * third)}${ch}${ch}${body.slice(2 * third)}${ch}`);
  }
  ok(`  \n${CODE}\n  `);
  ok(CODE.replace(/(.{20})/g, '$1\n')); // wrapped every 20 characters
});

test('text before and after the code is ignored', () => {
  ok(`Konfig-Code: ${CODE}`);
  ok(`${CODE}.`);
  ok(`Hier der Code:\n${CODE}\nGruß Pavel`);
  ok(`${CODE} Bitte nicht weitergeben`);
  ok(`${CODE}${CODE}`); // pasted twice
  ok(CODE.replace('PLATTENREGAL_CFG:', 'plattenregal_cfg:'));
  ok(CODE.slice('PLATTENREGAL_CFG:'.length)); // copied without the prefix
});

test('a cut-off or altered code is reported as damaged', () => {
  // Missing padding alone loses no data; any missing data character does.
  const unpadded = CODE.replace(/=+$/, '');
  ok(unpadded);
  for (const cut of [1, 2, 3, 4, 10, 40]) fails(unpadded.slice(0, -cut), 'damaged');
  fails('PLATTENREGAL_CFG:', 'damaged');
  fails('PLATTENREGAL_CFG:not-base64!', 'damaged');
  fails(encodeConfigCode([1, 2, 3]), 'damaged');
  fails('PLATTENREGAL_CFG:' + Buffer.from('"just a string"').toString('base64'), 'damaged');
  fails('PLATTENREGAL_CFG:' + Buffer.from([0xff, 0xfe, 0x7b, 0x7d]).toString('base64'), 'damaged');
});

test('empty input and other text are reported as such', () => {
  for (const raw of ['', '   ', '\n​ ', null, undefined]) fails(raw, 'empty');
  fails('https://pavelbal.github.io/plattenregal/', 'no-code');
  fails('Hallo, hier ist der Code', 'no-code');
  for (const word of ['Hallo', 'egal', 'abcd', 'e30=']) fails(word, 'no-code');
});

test('a code without client ID and API key is rejected', () => {
  fails(encodeConfigCode({ googleClientId: '', geminiApiKey: '  ', geminiModel: 'gemini-3.6-flash' }), 'no-data');
  fails(encodeConfigCode({}), 'no-data');
});

test('values are trimmed, missing ones become empty, the model is migrated', () => {
  ok(encodeConfigCode({ googleClientId: ' id-1 ', geminiApiKey: 42 }),
    { googleClientId: 'id-1', geminiApiKey: '', geminiModel: DEFAULT_GEMINI_MODEL });
  ok(encodeConfigCode({ geminiApiKey: 'k', geminiModel: 'gemini-2.5-flash' }),
    { googleClientId: '', geminiApiKey: 'k', geminiModel: DEFAULT_GEMINI_MODEL });
  ok(encodeConfigCode({ geminiApiKey: 'k', geminiModel: 'gemini-3.1-flash-lite', extra: 'ignored' }),
    { googleClientId: '', geminiApiKey: 'k', geminiModel: 'gemini-3.1-flash-lite' });
});

test('a code followed by text stuck to it is found without per-character decoding', () => {
  const unpadded = encodeConfigCode({ ...CONFIG, geminiModel: 'gemini-3.6-flash-xyz' });
  assert.ok(!unpadded.endsWith('='), 'fixture must need no padding');
  const expected = { ...CONFIG, geminiModel: 'gemini-3.6-flash-xyz' };
  ok(`${unpadded}Bitte nicht weitergeben`, expected);
  ok(`${unpadded}${'x'.repeat(5000)}`, expected);
});

test('a huge paste is answered quickly', () => {
  const junk = 'eyJ' + 'A'.repeat(20000);
  const start = performance.now();
  fails(`PLATTENREGAL_CFG:${junk}`, 'damaged');
  fails(junk, 'damaged');
  ok(`${CODE.replace(/=+$/, '')}${'y'.repeat(20000)}`);
  assert.ok(performance.now() - start < 500, `took ${Math.round(performance.now() - start)} ms`);
});

test('non-ASCII values survive the round trip', () => {
  ok(encodeConfigCode({ googleClientId: 'Grüße-ß-✓', geminiApiKey: 'k' }),
    { googleClientId: 'Grüße-ß-✓', geminiApiKey: 'k', geminiModel: DEFAULT_GEMINI_MODEL });
});

test('every Konfig-Code error is a key of the string catalog', () => {
  for (const [reason, key] of Object.entries(CONFIG_CODE_ERRORS)) {
    assert.equal(typeof de[key], 'string', `${reason}: ${key}`);
  }
});
