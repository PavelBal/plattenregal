import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';

import { testGeminiConnection } from '../js/services/gemini-service.js';

const RAW_KEY = '  test-key-123  ';
const KEY = 'test-key-123';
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

function headerValue(headers, name) {
  if (!headers) return undefined;
  if (typeof headers.get === 'function') return headers.get(name) ?? undefined;
  const entry = Object.entries(headers).find(([k]) => k.toLowerCase() === name.toLowerCase());
  return entry ? entry[1] : undefined;
}

afterEach(() => {
  globalThis.fetch = originalFetch;
});

test('sends the trimmed key as x-goog-api-key header, never in the URL', async () => {
  const calls = stubFetch(() => jsonResponse(200, {
    candidates: [{ content: { parts: [{ text: '{"ok":true}' }] } }]
  }));

  const ok = await testGeminiConnection({ apiKey: RAW_KEY, model: 'gemini-2.5-flash' });

  assert.equal(ok, true);
  assert.equal(calls.length, 1);
  const { url, options } = calls[0];
  const parsed = new URL(url);
  assert.equal(parsed.hostname, 'generativelanguage.googleapis.com');
  assert.equal(parsed.search, '', 'request URL must not have a query string');
  assert.equal(parsed.searchParams.has('key'), false);
  assert.ok(!url.includes(KEY), 'request URL must not contain the key');
  assert.equal(headerValue(options.headers, 'x-goog-api-key'), KEY);
  assert.equal(options.method, 'POST');
});

test('error messages never contain the key', async () => {
  stubFetch(() => jsonResponse(400, {
    error: { code: 400, message: 'API key not valid. Please pass a valid API key.', status: 'INVALID_ARGUMENT' }
  }));

  await assert.rejects(
    testGeminiConnection({ apiKey: RAW_KEY, model: 'gemini-2.5-flash' }),
    (err) => {
      assert.ok(err instanceof Error);
      assert.match(err.message, /Gemini API Fehler/);
      assert.ok(!err.message.includes(KEY), 'error message must not contain the key');
      return true;
    }
  );
});

test('a key echoed by the API is redacted from the error message', async () => {
  stubFetch(() => jsonResponse(403, {
    error: { code: 403, message: `Requests from referer <empty> are blocked for key ${KEY}.`, status: 'PERMISSION_DENIED' }
  }));

  await assert.rejects(
    testGeminiConnection({ apiKey: RAW_KEY, model: 'gemini-2.5-flash' }),
    (err) => {
      assert.ok(!err.message.includes(KEY), 'error message must not contain the key');
      assert.match(err.message, /blocked/);
      return true;
    }
  );
});
