import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';

import {
  DEFAULT_GEMINI_MODEL,
  analyzeCoverImage,
  migrateGeminiModel,
  suggestSorting,
  testGeminiConnection
} from '../js/services/gemini-service.js';

const RAW_KEY = '  test-key-123  ';
const KEY = 'test-key-123';
const MODEL = 'gemini-3.5-flash-lite';
const originalFetch = globalThis.fetch;

function stubFetch(responseFactory) {
  const calls = [];
  globalThis.fetch = async (url, options = {}) => {
    calls.push({ url: String(url), options });
    return responseFactory();
  };
  return calls;
}

function jsonResponse(status, body) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' }
  });
}

function okResponse(text) {
  return () => jsonResponse(200, { candidates: [{ content: { parts: [{ text }] } }] });
}

function headerValue(headers, name) {
  if (!headers) return undefined;
  if (typeof headers.get === 'function') return headers.get(name) ?? undefined;
  const entry = Object.entries(headers).find(([k]) => k.toLowerCase() === name.toLowerCase());
  return entry ? entry[1] : undefined;
}

function assertKeyOnlyInHeader({ url, options }) {
  const parsed = new URL(url);
  assert.equal(parsed.hostname, 'generativelanguage.googleapis.com');
  assert.equal(parsed.search, '', 'request URL must not have a query string');
  assert.ok(!url.includes(KEY), 'request URL must not contain the key');
  assert.equal(headerValue(options.headers, 'x-goog-api-key'), KEY);
}

afterEach(() => {
  globalThis.fetch = originalFetch;
});

const items = [
  { id: 'a', artist: 'A', title: 'X', format: 'CD', year: 2000, genre: 'Rock', subgenres: [], tags: [] },
  { id: 'b', artist: 'B', title: 'Y', format: 'Vinyl', year: 1990, genre: 'Jazz', subgenres: [], tags: [] }
];

const cases = [
  {
    name: 'testGeminiConnection',
    response: '{"ok":true}',
    run: () => testGeminiConnection({ apiKey: RAW_KEY, model: MODEL })
  },
  {
    name: 'analyzeCoverImage',
    response: '{"artist":"A","title":"X"}',
    run: () => analyzeCoverImage({ apiKey: RAW_KEY, model: MODEL, base64: 'AAAA' })
  },
  {
    name: 'suggestSorting',
    response: '{"name":"S","groups":[{"title":"G","itemIds":["a","b"]}]}',
    run: () => suggestSorting({ apiKey: RAW_KEY, model: MODEL, items, promptText: '' })
  }
];

for (const c of cases) {
  test(`${c.name} sends the trimmed key only as x-goog-api-key header`, async () => {
    const calls = stubFetch(okResponse(c.response));
    await c.run();
    assert.equal(calls.length, 1);
    assert.equal(calls[0].options.method, 'POST');
    assertKeyOnlyInHeader(calls[0]);
  });

  test(`${c.name} sends no sampling parameters`, async () => {
    const calls = stubFetch(okResponse(c.response));
    await c.run();
    const config = JSON.parse(calls[0].options.body).generationConfig;
    assert.deepEqual(config, { responseMimeType: 'application/json' });
  });
}

test('a whitespace-only key is rejected before any request is sent', async () => {
  const calls = stubFetch(okResponse('{"ok":true}'));
  await assert.rejects(
    testGeminiConnection({ apiKey: '   ', model: MODEL }),
    /Kein Gemini API-Key/
  );
  assert.equal(calls.length, 0, 'fetch must not be called');
});

test('a key echoed by the API is redacted from the error message', async () => {
  stubFetch(() => jsonResponse(403, {
    error: { code: 403, message: `Requests from referer <empty> are blocked for key ${KEY}.`, status: 'PERMISSION_DENIED' }
  }));

  await assert.rejects(
    testGeminiConnection({ apiKey: RAW_KEY, model: MODEL }),
    (err) => {
      assert.ok(err instanceof Error);
      assert.ok(!err.message.includes(KEY), 'error message must not contain the key');
      assert.match(err.message, /blocked/);
      return true;
    }
  );
});

for (const [label, badKey] of [['NUL', 'test\u0000key-123'], ['newline', 'test\nkey-123'], ['non-ASCII', 'test-kéy-123']]) {
  test(`a key with a ${label} character is rejected before any request is sent`, async () => {
    const calls = stubFetch(okResponse('{"ok":true}'));
    await assert.rejects(
      testGeminiConnection({ apiKey: `  ${badKey}  `, model: MODEL }),
      (err) => {
        assert.equal(err.message, 'Der Gemini API-Key enthält ungültige Zeichen. Bitte in den Einstellungen neu eintragen.');
        assert.ok(!err.message.includes(badKey), 'error message must not contain the key');
        assert.ok(!err.message.includes('key-123'), 'error message must not contain parts of the key');
        return true;
      }
    );
    assert.equal(calls.length, 0, 'fetch must not be called');
  });
}

test('the old default model becomes the current default, other models stay', () => {
  assert.equal(DEFAULT_GEMINI_MODEL, 'gemini-3.5-flash-lite');
  assert.equal(migrateGeminiModel('gemini-2.5-flash'), DEFAULT_GEMINI_MODEL);
  assert.equal(migrateGeminiModel('  gemini-2.5-flash  '), DEFAULT_GEMINI_MODEL);
  for (const empty of [undefined, null, '', '   ', 42]) {
    assert.equal(migrateGeminiModel(empty), DEFAULT_GEMINI_MODEL, `empty value ${JSON.stringify(empty)}`);
  }
  assert.equal(migrateGeminiModel('gemini-3.6-flash'), 'gemini-3.6-flash');
  assert.equal(migrateGeminiModel(' gemini-2.5-pro '), 'gemini-2.5-pro');
});

for (const model of [undefined, '', '   ']) {
  test(`a request without a model (${JSON.stringify(model)}) uses the default model`, async () => {
    const calls = stubFetch(okResponse('{"ok":true}'));
    await testGeminiConnection({ apiKey: RAW_KEY, model });
    assert.equal(new URL(calls[0].url).pathname, `/v1beta/models/${DEFAULT_GEMINI_MODEL}:generateContent`);
  });
}
