import { t } from '../i18n/i18n.js';

// Default model for photo recognition and AI sortings.
export const DEFAULT_GEMINI_MODEL = 'gemini-3.5-flash-lite';
// The default before gemini-3.5-flash-lite. New API keys get HTTP 404 for it.
const LEGACY_DEFAULT_GEMINI_MODEL = 'gemini-2.5-flash';

// Model to use for a stored or imported value: an empty value and the old default become the
// current default, any other model stays as the user typed it (trimmed).
export function migrateGeminiModel(model) {
  const clean = typeof model === 'string' ? model.trim() : '';
  if (!clean || clean === LEGACY_DEFAULT_GEMINI_MODEL) return DEFAULT_GEMINI_MODEL;
  return clean;
}

function extractJson(text) {
  if (!text) throw new Error(t('gemini.error.emptyAnswer'));
  const trimmed = text.trim();
  try {
    return JSON.parse(trimmed);
  } catch {
    const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
    if (fenced) return JSON.parse(fenced[1].trim());
    const start = trimmed.indexOf('{');
    const end = trimmed.lastIndexOf('}');
    if (start !== -1 && end > start) {
      return JSON.parse(trimmed.slice(start, end + 1));
    }
    throw new Error(t('gemini.error.noJson'));
  }
}

async function callGemini({ apiKey, model, parts }) {
  const key = (apiKey || '').trim();
  if (!key) {
    throw new Error(t('gemini.error.noKey'));
  }
  // Header values must be visible ASCII. Reject anything else up front with a
  // fixed message so the browser's own error (which may quote the value) never shows.
  if (!/^[\x21-\x7E]+$/.test(key)) {
    throw new Error(t('gemini.error.invalidKey'));
  }
  const cleanModel = (model || '').trim() || DEFAULT_GEMINI_MODEL;
  // The key goes into the x-goog-api-key header, never into the URL,
  // so it stays out of server and proxy URL logs and copied request URLs.
  // Devtools and HAR exports still show request headers, including this one.
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(cleanModel)}:generateContent`;

  const res = await fetch(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-goog-api-key': key
    },
    body: JSON.stringify({
      contents: [{ role: 'user', parts }],
      // No temperature, topP or topK: gemini-3.5-flash-lite and newer models ignore them, and
      // Google announced HTTP 400 for them in later models.
      generationConfig: {
        responseMimeType: 'application/json'
      }
    })
  });

  if (!res.ok) {
    const err = await res.json().catch(() => ({}));
    const rawMsg = String(err?.error?.message || `HTTP ${res.status}`);
    // Never show the key, even if the API echoes it back.
    const msg = rawMsg.split(key).join('***');
    throw new Error(t('gemini.error.api', { message: msg }));
  }

  const data = await res.json();
  const text = data?.candidates?.[0]?.content?.parts?.map((p) => p.text || '').join('') || '';
  return extractJson(text);
}

// At most this many of the collection's genres go into the photo prompt.
export const MAX_PROMPT_GENRES = 60;

// The genres an item saved without one gets ("Sonstiges" / "Other", also normalizeItem()'s German
// fallback): not suggested to the model, but their spelling is still taken.
const EMPTY_GENRE_FILLS = new Set(['sonstiges', 'other']);

// The collection's genres, most frequent first (ties in German collation, like the genre filter),
// each once.
export function collectionGenres(items = []) {
  const counts = new Map();
  for (const item of items) {
    const genre = String(item?.genre ?? '').trim();
    if (genre) counts.set(genre, (counts.get(genre) || 0) + 1);
  }
  return [...counts.keys()].sort((a, b) => counts.get(b) - counts.get(a) || a.localeCompare(b, 'de', { sensitivity: 'base' }));
}

// Photo → metadata in the app language. existingGenres (collectionGenres()): the model is asked to
// prefer one of them (Q57; the empty-genre fills are left out), and a returned genre that equals
// any of them apart from case takes its spelling, so the genre filter does not split.
export async function analyzeCoverImage({ apiKey, model, base64, mimeType = 'image/jpeg', existingGenres = [] }) {
  const suggested = existingGenres.filter((g) => !EMPTY_GENRE_FILLS.has(g.trim().toLowerCase()));
  let prompt = t('gemini.prompt.cover');
  if (suggested.length) {
    prompt = `${prompt}\n${t('gemini.prompt.coverGenres', { genres: JSON.stringify(suggested.slice(0, MAX_PROMPT_GENRES)) })}`;
  }

  const info = await callGemini({
    apiKey,
    model,
    parts: [
      { text: prompt },
      { inlineData: { mimeType, data: base64 } }
    ]
  });
  if (info && typeof info.genre === 'string') {
    const wanted = info.genre.trim().toLowerCase();
    const known = existingGenres.find((g) => g.trim().toLowerCase() === wanted);
    if (known) info.genre = known;
  }
  return info;
}

export async function suggestSorting({ apiKey, model, items, promptText }) {
  if (!items || items.length === 0) {
    throw new Error(t('gemini.error.noItems'));
  }

  const compactItems = items.map((i) => ({
    id: i.id,
    artist: i.artist,
    title: i.title,
    format: i.format,
    year: i.year,
    genre: i.genre,
    subgenres: i.subgenres,
    tags: i.tags
  }));

  const userGoal = (promptText || '').trim() || t('gemini.prompt.defaultGoal');

  const prompt = t('gemini.prompt.sorting', { goal: userGoal, items: JSON.stringify(compactItems) });

  const result = await callGemini({
    apiKey,
    model,
    parts: [{ text: prompt }]
  });

  // Validate & sanitize returned groups against existing IDs
  const validSet = new Set(items.map((i) => i.id));
  const used = new Set();
  const cleanGroups = [];

  for (const g of (Array.isArray(result.groups) ? result.groups : [])) {
    const ids = [];
    for (const id of (Array.isArray(g.itemIds) ? g.itemIds : [])) {
      if (validSet.has(id) && !used.has(id)) {
        used.add(id);
        ids.push(id);
      }
    }
    if (ids.length > 0) {
      cleanGroups.push({
        id: `ai-g-${cleanGroups.length + 1}`,
        title: String(g.title || t('ai.defaultGroupTitle', { n: cleanGroups.length + 1 })).trim(),
        rationale: String(g.rationale || '').trim(),
        itemIds: ids
      });
    }
  }

  // Append any omitted items safely
  const missing = items.filter((i) => !used.has(i.id)).map((i) => i.id);
  if (missing.length > 0) {
    cleanGroups.push({
      id: `ai-g-rest`,
      title: t('ai.restGroup.title'),
      rationale: t('ai.restGroup.rationale'),
      itemIds: missing
    });
  }

  return {
    name: String(result.name || t('ai.defaultName')).trim().slice(0, 45),
    description: String(result.description || '').trim(),
    prompt: userGoal,
    groups: cleanGroups
  };
}

export async function testGeminiConnection({ apiKey, model }) {
  const res = await callGemini({
    apiKey,
    model,
    parts: [{ text: t('gemini.prompt.test') }]
  });
  return Boolean(res && res.ok);
}
