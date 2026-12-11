import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';

import {
  DEFAULT_GEMINI_MODEL,
  MAX_PROMPT_GENRES,
  analyzeCoverImage,
  collectionGenres,
  migrateGeminiModel,
  suggestSorting,
  testGeminiConnection
} from '../js/services/gemini-service.js';
import { setLanguage } from '../js/i18n/i18n.js';
import en from '../js/i18n/en.js';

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

// --- Exact request texts (issue #24): the prompts live in the string catalog. The confidence values
// are high | medium | low in both languages (shown via confidenceLabel()). ---

const COVER_PROMPT = `Du bist ein Musik-Archivar. Analysiere das Foto einer CD, Schallplatte (Vinyl), eines Covers, eines Labels oder Barcodes.
Identifiziere das Album so präzise wie möglich. Antworte ausschließlich mit einem JSON-Objekt mit exakt diesen Feldern:
{
  "artist": "Name des Interpreten / der Band",
  "title": "Titel des Albums",
  "format": "Vinyl" | "CD" | "Kassette" | "Sonstiges",
  "year": 2015,
  "genre": "Hauptgenre (z. B. Rock, Hip-Hop, Jazz, Electronic, Pop, Klassik, Neoklassik / Ambient, Metal, Indie, Soul / Funk)",
  "subgenres": ["Subgenre 1", "Subgenre 2"],
  "label": "Plattenlabel falls bekannt oder sichtbar, sonst leerer String",
  "catalogNumber": "Katalognummer falls sichtbar, sonst leerer String",
  "notes": "Kurze sachliche Info (z. B. Edition, Besonderheit, Live-Album) oder leerer String",
  "confidence": "high" | "medium" | "low"
}
Wenn etwas unklar ist, schätze plausibel oder lasse es leer (year: null). Keine Erklärtexte außerhalb des JSON.`;

const SORT_PROMPT_HEAD = `Du bist ein Musik-Kurator und Regal-Architekt.
Aufgabe: Erstelle eine Sortierung/Gruppierung für alle unten aufgelisteten Medien.
`;
const SORT_PROMPT_RULES = `

Regeln:
1. Jede Medium-ID aus der Liste muss genau EINMAL in genau einer Gruppe vorkommen.
2. Erfinde keine IDs und lasse keine ID weg.
3. Sortiere die IDs auch innerhalb jeder Gruppe sinnvoll.
4. Antworte ausschließlich mit diesem JSON-Schema:
{
  "name": "Kurzer prägnanter Name der Sortierung (max. 35 Zeichen)",
  "description": "1 Satz Beschreibung der Sortierlogik",
  "groups": [
    {
      "title": "Gruppen- bzw. Fachname",
      "rationale": "Kurze Begründung (max. 1 Satz)",
      "itemIds": ["id-1", "id-2"]
    }
  ]
}

Medien-Katalog:
`;
const DEFAULT_SORT_GOAL = 'Schlage eine sinnvolle, musikalisch stimmige Gruppierung für mein physisches Plattenregal vor (z. B. nach Stimmung, Klangwelt oder Epochen).';

function sortPrompt(goal, list) {
  return `${SORT_PROMPT_HEAD}Wunsch des Nutzers: "${goal}"${SORT_PROMPT_RULES}${JSON.stringify(list)}`;
}

const compact = items.map(({ id, artist, title, format, year, genre, subgenres, tags }) => ({ id, artist, title, format, year, genre, subgenres, tags }));

test('analyzeCoverImage sends the exact recognition prompt and the photo', async () => {
  const calls = stubFetch(okResponse('{"artist":"A","title":"X"}'));
  await analyzeCoverImage({ apiKey: RAW_KEY, model: MODEL, base64: 'AAAA', mimeType: 'image/png' });
  const body = JSON.parse(calls[0].options.body);
  assert.deepEqual(body.contents, [{ role: 'user', parts: [{ text: COVER_PROMPT }, { inlineData: { mimeType: 'image/png', data: 'AAAA' } }] }]);
});

test('suggestSorting sends the exact sorting prompt, with the default or the typed goal', async () => {
  for (const [promptText, goal] of [['', DEFAULT_SORT_GOAL], ['   ', DEFAULT_SORT_GOAL], ['  Nach Farbe  ', 'Nach Farbe']]) {
    const calls = stubFetch(okResponse('{"name":"S","groups":[{"title":"G","itemIds":["a","b"]}]}'));
    const result = await suggestSorting({ apiKey: RAW_KEY, model: MODEL, items, promptText });
    const body = JSON.parse(calls[0].options.body);
    assert.deepEqual(body.contents, [{ role: 'user', parts: [{ text: sortPrompt(goal, compact) }] }]);
    assert.equal(result.prompt, goal);
  }
});

test('testGeminiConnection sends the exact test prompt', async () => {
  const calls = stubFetch(okResponse('{"ok":true}'));
  await testGeminiConnection({ apiKey: RAW_KEY, model: MODEL });
  assert.deepEqual(JSON.parse(calls[0].options.body).contents, [{ role: 'user', parts: [{ text: 'Antworte mit {"ok": true}' }] }]);
});

test('suggestSorting fills a missing name, group title and the rest group with fixed texts', async () => {
  stubFetch(okResponse('{"groups":[{"itemIds":["a"]}]}'));
  const result = await suggestSorting({ apiKey: RAW_KEY, model: MODEL, items, promptText: 'x' });
  assert.equal(result.name, 'KI-Sortierung');
  assert.equal(result.description, '');
  assert.deepEqual(result.groups, [
    { id: 'ai-g-1', title: 'Gruppe 1', rationale: '', itemIds: ['a'] },
    { id: 'ai-g-rest', title: 'Weitere Medien', rationale: 'Automatisch ergänzt', itemIds: ['b'] }
  ]);
});

test('error messages of the Gemini service', async () => {
  await assert.rejects(suggestSorting({ apiKey: RAW_KEY, model: MODEL, items: [], promptText: '' }),
    { message: 'Dein Katalog enthält noch keine Medien zum Sortieren.' });
  await assert.rejects(testGeminiConnection({ apiKey: '', model: MODEL }),
    { message: 'Kein Gemini API-Key hinterlegt. Bitte in den Einstellungen eintragen.' });
  stubFetch(okResponse(''));
  await assert.rejects(testGeminiConnection({ apiKey: RAW_KEY, model: MODEL }), { message: 'Leere Antwort von der Gemini API.' });
  stubFetch(okResponse('kein json'));
  await assert.rejects(testGeminiConnection({ apiKey: RAW_KEY, model: MODEL }), { message: 'Die KI-Antwort enthielt kein gültiges JSON.' });
  stubFetch(() => jsonResponse(500, {}));
  await assert.rejects(testGeminiConnection({ apiKey: RAW_KEY, model: MODEL }), { message: 'Gemini API Fehler: HTTP 500' });
  stubFetch(() => jsonResponse(400, { error: { message: 'Bad model' } }));
  await assert.rejects(testGeminiConnection({ apiKey: RAW_KEY, model: MODEL }), { message: 'Gemini API Fehler: Bad model' });
});

// --- The collection's genres and English requests (issue #24, Q57) ---

const GENRE_LINE_DE = (genres) => `Genres, die schon in der Sammlung vorkommen: ${JSON.stringify(genres)}
Wenn eines davon passt, verwende es für "genre" genau so geschrieben; sonst nenne ein passendes Genre (wie in den Beispielen oben).`;

test('collectionGenres(): each genre once, most frequent first, ties alphabetical', () => {
  const list = [{ genre: 'Rock' }, { genre: 'jazz' }, { genre: ' Rock ' }, { genre: 'Ambient' }, { genre: '' }, {}, { genre: 'Ärger' }, { genre: 'Jazz' }];
  assert.deepEqual(collectionGenres(list), ['Rock', 'Ambient', 'Ärger', 'jazz', 'Jazz']);
  assert.deepEqual(collectionGenres([]), []);
});

test('analyzeCoverImage sends the collection\'s genres and takes their spelling', async () => {
  const calls = stubFetch(okResponse('{"artist":"A","title":"X","genre":"hip-hop "}'));
  const info = await analyzeCoverImage({ apiKey: RAW_KEY, model: MODEL, base64: 'AAAA', existingGenres: ['Hip-Hop', 'Jazz'] });
  assert.equal(JSON.parse(calls[0].options.body).contents[0].parts[0].text, `${COVER_PROMPT}\n${GENRE_LINE_DE(['Hip-Hop', 'Jazz'])}`);
  assert.equal(info.genre, 'Hip-Hop');
  // A new genre stays as answered; no genres, no genre line.
  stubFetch(okResponse('{"genre":"Shoegaze"}'));
  assert.equal((await analyzeCoverImage({ apiKey: RAW_KEY, model: MODEL, base64: 'AAAA', existingGenres: ['Jazz'] })).genre, 'Shoegaze');
  const plain = stubFetch(okResponse('{"genre":"Jazz"}'));
  await analyzeCoverImage({ apiKey: RAW_KEY, model: MODEL, base64: 'AAAA', existingGenres: [] });
  assert.equal(JSON.parse(plain[0].options.body).contents[0].parts[0].text, COVER_PROMPT);
  // The empty-genre fills are not suggested, but their spelling is still taken.
  const fills = stubFetch(okResponse('{"genre":"sonstiges"}'));
  const filled = await analyzeCoverImage({ apiKey: RAW_KEY, model: MODEL, base64: 'AAAA', existingGenres: ['Sonstiges', 'Jazz', 'Other'] });
  assert.equal(JSON.parse(fills[0].options.body).contents[0].parts[0].text, `${COVER_PROMPT}\n${GENRE_LINE_DE(['Jazz'])}`);
  assert.equal(filled.genre, 'Sonstiges');
  const onlyFills = stubFetch(okResponse('{"genre":"Jazz"}'));
  await analyzeCoverImage({ apiKey: RAW_KEY, model: MODEL, base64: 'AAAA', existingGenres: ['Other'] });
  assert.equal(JSON.parse(onlyFills[0].options.body).contents[0].parts[0].text, COVER_PROMPT);
  // At most MAX_PROMPT_GENRES are sent; the spelling of any of them is taken.
  const many = Array.from({ length: MAX_PROMPT_GENRES + 5 }, (_, i) => `Genre ${i}`);
  const capped = stubFetch(okResponse(`{"genre":"genre ${MAX_PROMPT_GENRES + 2}"}`));
  const last = await analyzeCoverImage({ apiKey: RAW_KEY, model: MODEL, base64: 'AAAA', existingGenres: many });
  assert.equal(JSON.parse(capped[0].options.body).contents[0].parts[0].text,
    `${COVER_PROMPT}\n${GENRE_LINE_DE(many.slice(0, MAX_PROMPT_GENRES))}`);
  assert.equal(last.genre, `Genre ${MAX_PROMPT_GENRES + 2}`);
});

test('English: the prompts, the genre line and the fallbacks follow the app language', async () => {
  try {
    setLanguage('en');
    const cover = stubFetch(okResponse('{"genre":"rock","confidence":"high"}'));
    const info = await analyzeCoverImage({ apiKey: RAW_KEY, model: MODEL, base64: 'AAAA', existingGenres: ['Rock'] });
    const coverText = JSON.parse(cover[0].options.body).contents[0].parts[0].text;
    assert.equal(coverText, `${en['gemini.prompt.cover']}\n${en['gemini.prompt.coverGenres'].replace('{genres}', '["Rock"]')}`);
    assert.match(coverText, /^You are a music archivist\./);
    assert.match(coverText, /"format": "Vinyl" \| "CD" \| "Kassette" \| "Sonstiges"/); // stored values stay
    assert.match(coverText, /"confidence": "high" \| "medium" \| "low"/);
    assert.match(coverText, /otherwise name the genre in English\.$/);
    assert.equal(info.genre, 'Rock');

    const sorting = stubFetch(okResponse('{"groups":[{"itemIds":["a"]}]}'));
    const result = await suggestSorting({ apiKey: RAW_KEY, model: MODEL, items, promptText: '' });
    const sortText = JSON.parse(sorting[0].options.body).contents[0].parts[0].text;
    assert.equal(sortText, en['gemini.prompt.sorting']
      .replace('{goal}', en['gemini.prompt.defaultGoal']).replace('{items}', JSON.stringify(compact)));
    assert.match(sortText, /Write the name, the description, the group titles and the rationales in English\./);
    assert.equal(sortText.split('\n').pop(), JSON.stringify(compact)); // the item list stays the last line
    assert.equal(result.name, 'AI sorting');
    assert.deepEqual(result.groups, [
      { id: 'ai-g-1', title: 'Group 1', rationale: '', itemIds: ['a'] },
      { id: 'ai-g-rest', title: 'More items', rationale: 'Added automatically', itemIds: ['b'] }
    ]);

    const ping = stubFetch(okResponse('{"ok":true}'));
    await testGeminiConnection({ apiKey: RAW_KEY, model: MODEL });
    assert.equal(JSON.parse(ping[0].options.body).contents[0].parts[0].text, 'Answer with {"ok": true}');
    await assert.rejects(testGeminiConnection({ apiKey: '', model: MODEL }), { message: en['gemini.error.noKey'] });
  } finally {
    setLanguage('de');
  }
});
