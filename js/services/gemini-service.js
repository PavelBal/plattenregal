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
  if (!text) throw new Error('Leere Antwort von der Gemini API.');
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
    throw new Error('Die KI-Antwort enthielt kein gültiges JSON.');
  }
}

async function callGemini({ apiKey, model, parts }) {
  const key = (apiKey || '').trim();
  if (!key) {
    throw new Error('Kein Gemini API-Key hinterlegt. Bitte in den Einstellungen eintragen.');
  }
  // Header values must be visible ASCII. Reject anything else up front with a
  // fixed message so the browser's own error (which may quote the value) never shows.
  if (!/^[\x21-\x7E]+$/.test(key)) {
    throw new Error('Der Gemini API-Key enthält ungültige Zeichen. Bitte in den Einstellungen neu eintragen.');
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
    throw new Error(`Gemini API Fehler: ${msg}`);
  }

  const data = await res.json();
  const text = data?.candidates?.[0]?.content?.parts?.map((p) => p.text || '').join('') || '';
  return extractJson(text);
}

export async function analyzeCoverImage({ apiKey, model, base64, mimeType = 'image/jpeg' }) {
  const prompt = `Du bist ein Musik-Archivar. Analysiere das Foto einer CD, Schallplatte (Vinyl), eines Covers, eines Labels oder Barcodes.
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
  "confidence": "hoch" | "mittel" | "niedrig"
}
Wenn etwas unklar ist, schätze plausibel oder lasse es leer (year: null). Keine Erklärtexte außerhalb des JSON.`;

  return await callGemini({
    apiKey,
    model,
    parts: [
      { text: prompt },
      { inlineData: { mimeType, data: base64 } }
    ]
  });
}

export async function suggestSorting({ apiKey, model, items, promptText }) {
  if (!items || items.length === 0) {
    throw new Error('Dein Katalog enthält noch keine Medien zum Sortieren.');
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

  const userGoal = (promptText || '').trim() ||
    'Schlage eine sinnvolle, musikalisch stimmige Gruppierung für mein physisches Plattenregal vor (z. B. nach Stimmung, Klangwelt oder Epochen).';

  const prompt = `Du bist ein Musik-Kurator und Regal-Architekt.
Aufgabe: Erstelle eine Sortierung/Gruppierung für alle unten aufgelisteten Medien.
Wunsch des Nutzers: "${userGoal}"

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
${JSON.stringify(compactItems)}`;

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
        title: String(g.title || `Gruppe ${cleanGroups.length + 1}`).trim(),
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
      title: 'Weitere Medien',
      rationale: 'Automatisch ergänzt',
      itemIds: missing
    });
  }

  return {
    name: String(result.name || 'KI-Sortierung').trim().slice(0, 45),
    description: String(result.description || '').trim(),
    prompt: userGoal,
    groups: cleanGroups
  };
}

export async function testGeminiConnection({ apiKey, model }) {
  const res = await callGemini({
    apiKey,
    model,
    parts: [{ text: 'Antworte mit {"ok": true}' }]
  });
  return Boolean(res && res.ok);
}
