// v3: the active sorting is a per-device setting (settings.activeSortingId), not catalog data.
// v4: items carry coverUpdatedAt, the version of their own cover photo (issue #9).
export const SCHEMA_VERSION = 4;

export const FORMAT_OPTIONS = ['Vinyl', 'CD', 'Kassette', 'Sonstiges'];
export const CONDITION_OPTIONS = ['', 'M (Mint)', 'NM (Near Mint)', 'VG+ (Very Good+)', 'VG (Very Good)', 'G (Good)'];

// Stored values; their display labels come from the string catalog (sortFieldLabel(),
// formatLabel() in js/i18n/i18n.js).
export const SORT_FIELDS = ['artist', 'title', 'year', 'genre', 'format', 'addedAt', 'rating'];
export const GROUP_BY_OPTIONS = ['none', 'genre', 'format', 'decade', 'artistLetter', 'rating'];

export function generateId(prefix = 'id') {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return `${prefix}-${crypto.randomUUID()}`;
  }
  return `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 9)}`;
}

// Names and descriptions are the stored German canonical values; the app shows builtin sortings
// in its language (sortingName(), sortingDescription()).
export function getDefaultSortings() {
  return [
    {
      id: 'builtin-shelf',
      name: 'Mein Regal',
      type: 'shelf',
      builtin: true,
      description: 'Physische Anordnung genau wie in deinem Regal'
    },
    {
      id: 'builtin-artist',
      name: 'Interpret A–Z',
      type: 'rules',
      builtin: true,
      description: 'Alphabetisch nach Interpret, dann Erscheinungsjahr',
      groupBy: 'none',
      criteria: [
        { field: 'artist', direction: 'asc' },
        { field: 'year', direction: 'asc' },
        { field: 'title', direction: 'asc' }
      ]
    },
    {
      id: 'builtin-genre-year',
      name: 'Genre & Jahr',
      type: 'rules',
      builtin: true,
      description: 'Gruppiert nach Genre, innerhalb chronologisch',
      groupBy: 'genre',
      criteria: [
        { field: 'year', direction: 'asc' },
        { field: 'artist', direction: 'asc' }
      ]
    },
    {
      id: 'builtin-recent',
      name: 'Neuzugänge',
      type: 'rules',
      builtin: true,
      description: 'Zuletzt hinzugefügte Medien zuerst',
      groupBy: 'none',
      criteria: [
        { field: 'addedAt', direction: 'desc' }
      ]
    }
  ];
}

// The two default shelf sections as migrateCatalog() stores them for a catalog without any:
// fixed German names, so loading and migrating never depend on the app language.
const STORED_DEFAULT_SECTION_NAMES = ['Fach 1 – Vinyl', 'Fach 2 – CDs'];

// A new, empty catalog. The app passes the section names in its language (content it creates is
// stored in the language of that moment); migrateCatalog() uses the fixed German ones.
export function createEmptyCatalog(sectionNames = STORED_DEFAULT_SECTION_NAMES) {
  const now = new Date().toISOString();
  return {
    schemaVersion: SCHEMA_VERSION,
    updatedAt: now,
    revision: 1,
    items: [],
    shelf: {
      sections: [
        { id: 'sec-1', name: sectionNames[0], itemIds: [] },
        { id: 'sec-2', name: sectionNames[1], itemIds: [] }
      ]
    },
    sortings: getDefaultSortings()
  };
}

export function normalizeItem(raw = {}) {
  const now = new Date().toISOString();
  const parsedYear = raw.year !== null && raw.year !== undefined && raw.year !== ''
    ? parseInt(raw.year, 10)
    : null;
  const parsedRating = raw.rating !== null && raw.rating !== undefined && raw.rating !== ''
    ? Math.max(0, Math.min(5, parseInt(raw.rating, 10)))
    : 0;

  return {
    id: String(raw.id || generateId('med')),
    artist: String(raw.artist || '').trim() || 'Unbekannter Interpret',
    title: String(raw.title || '').trim() || 'Unbekanntes Album',
    format: FORMAT_OPTIONS.includes(raw.format) ? raw.format : 'Vinyl',
    year: Number.isFinite(parsedYear) ? parsedYear : null,
    genre: String(raw.genre || '').trim() || 'Sonstiges',
    subgenres: Array.isArray(raw.subgenres)
      ? raw.subgenres.map((s) => String(s).trim()).filter(Boolean)
      : (typeof raw.subgenres === 'string'
        ? raw.subgenres.split(',').map((s) => s.trim()).filter(Boolean)
        : []),
    label: String(raw.label || '').trim(),
    catalogNumber: String(raw.catalogNumber || '').trim(),
    condition: String(raw.condition || '').trim(),
    rating: Number.isFinite(parsedRating) ? parsedRating : 0,
    notes: String(raw.notes || '').trim(),
    tags: Array.isArray(raw.tags)
      ? raw.tags.map((t) => String(t).trim()).filter(Boolean)
      : (typeof raw.tags === 'string'
        ? raw.tags.split(',').map((t) => t.trim()).filter(Boolean)
        : []),
    coverUrl: String(raw.coverUrl || '').trim(),
    coverDriveFileId: raw.coverDriveFileId ? String(raw.coverDriveFileId) : null,
    hasLocalCover: Boolean(raw.hasLocalCover),
    // Set when an own photo is added, replaced or removed. null: unknown (v3 and older, or
    // dropped by a client before v4).
    coverUpdatedAt: typeof raw.coverUpdatedAt === 'string' && raw.coverUpdatedAt.trim() ? raw.coverUpdatedAt.trim() : null,
    addedAt: raw.addedAt || now,
    updatedAt: raw.updatedAt || now
  };
}

// The item shows an own photo (cached locally and/or on Drive), not an official cover URL.
export function hasOwnCover(item) {
  return !item.coverUrl && Boolean(item.hasLocalCover || item.coverDriveFileId);
}

// An own photo that is not on Drive yet: its only copy is in some device's cover cache.
export function isCoverPending(item) {
  return hasOwnCover(item) && !item.coverDriveFileId;
}

// A cached copy is this device's own pending photo (to show and to upload) only when its version
// is the item's, or the item's version is unknown (v3 and older, or dropped by an old client).
// A pending item with another version is another device's newer photo.
export function isOwnPendingCopy(item, cachedVersion) {
  return isCoverPending(item) && (item.coverUpdatedAt == null || isCoverCurrent(item, cachedVersion));
}

// A cached own photo is current while its version equals the item's coverUpdatedAt. Missing
// values count as null on both sides: legacy cache entries match legacy items.
export function isCoverCurrent(item, cachedVersion) {
  return (item.coverUpdatedAt ?? null) === (cachedVersion ?? null);
}

export function migrateCatalog(raw) {
  if (!raw) return createEmptyCatalog();

  // Support plain array export (v0 / simple list)
  let source = Array.isArray(raw) ? { items: raw } : { ...raw };
  const items = Array.isArray(source.items) ? source.items.map(normalizeItem) : [];
  const validIds = new Set(items.map((i) => i.id));

  // Normalize shelf sections & strip stale/duplicate IDs
  const seenInShelf = new Set();
  let sections = [];
  if (source.shelf && Array.isArray(source.shelf.sections) && source.shelf.sections.length > 0) {
    sections = source.shelf.sections.map((sec, idx) => {
      const cleanIds = [];
      for (const id of (Array.isArray(sec.itemIds) ? sec.itemIds : [])) {
        if (validIds.has(id) && !seenInShelf.has(id)) {
          seenInShelf.add(id);
          cleanIds.push(id);
        }
      }
      return {
        id: String(sec.id || generateId(`sec${idx + 1}`)),
        name: String(sec.name || `Fach ${idx + 1}`).trim(),
        itemIds: cleanIds
      };
    });
  } else {
    sections = [
      { id: 'sec-1', name: STORED_DEFAULT_SECTION_NAMES[0], itemIds: items.filter((i) => i.format === 'Vinyl').map((i) => i.id) },
      { id: 'sec-2', name: STORED_DEFAULT_SECTION_NAMES[1], itemIds: items.filter((i) => i.format !== 'Vinyl').map((i) => i.id) }
    ];
  }

  // Merge builtin sortings with user-saved sortings
  const defaults = getDefaultSortings();
  const defaultIds = new Set(defaults.map((s) => s.id));
  const customSortings = Array.isArray(source.sortings)
    ? source.sortings
        .filter((s) => s && s.id && !defaultIds.has(s.id))
        .map((s) => {
          if (s.type === 'ai') {
            return {
              id: String(s.id),
              name: String(s.name || 'KI-Sortierung').trim(),
              type: 'ai',
              builtin: false,
              description: String(s.description || '').trim(),
              prompt: String(s.prompt || '').trim(),
              createdAt: s.createdAt || new Date().toISOString(),
              groups: Array.isArray(s.groups)
                ? s.groups.map((g, i) => ({
                    id: String(g.id || `g-${i}`),
                    title: String(g.title || `Gruppe ${i + 1}`).trim(),
                    rationale: String(g.rationale || '').trim(),
                    itemIds: Array.isArray(g.itemIds) ? g.itemIds.filter((id) => validIds.has(id)) : []
                  }))
                : []
            };
          }
          return {
            id: String(s.id),
            name: String(s.name || 'Eigene Sortierung').trim(),
            type: 'rules',
            builtin: false,
            description: String(s.description || '').trim(),
            groupBy: GROUP_BY_OPTIONS.includes(s.groupBy) ? s.groupBy : 'none',
            criteria: Array.isArray(s.criteria) && s.criteria.length > 0
              ? s.criteria
                  .filter((c) => c && SORT_FIELDS.includes(c.field))
                  .slice(0, 3)
                  .map((c) => ({
                    field: c.field,
                    direction: c.direction === 'desc' ? 'desc' : 'asc'
                  }))
              : [{ field: 'artist', direction: 'asc' }]
          };
        })
    : [];

  const sortings = [...defaults, ...customSortings];

  // v2 → v3: activeSortingId is dropped (main.js takes this device's value over into the
  // settings first). v3 → v4: normalizeItem() adds coverUpdatedAt (null). updatedAt and revision
  // stay: a migration is not a catalog change and uploads nothing.
  return {
    schemaVersion: SCHEMA_VERSION,
    updatedAt: source.updatedAt || new Date().toISOString(),
    revision: Number.isFinite(source.revision) ? source.revision : 1,
    items,
    shelf: { sections },
    sortings
  };
}

// The demo collection. text(key) returns the app's string catalog text (t() in main.js): section
// names, notes, tags and one genre are created in the app language and then stored as they are.
// This module does not import the i18n module, so loading stays language-independent.
export function createDemoCatalog(text) {
  const catalog = createEmptyCatalog([text('catalog.section.vinyl'), text('catalog.section.cds')]);
  const now = Date.now();
  const demos = [
    {
      id: 'demo-1',
      artist: 'Kendrick Lamar',
      title: 'To Pimp a Butterfly',
      format: 'Vinyl',
      year: 2015,
      genre: 'Hip-Hop',
      subgenres: ['Jazz Rap', 'Conscious Hip-Hop'],
      label: 'Top Dawg Entertainment',
      condition: 'NM (Near Mint)',
      rating: 5,
      notes: text('demo.notes.butterfly'),
      tags: [text('demo.tag.favorite'), text('demo.tag.evening')],
      addedAt: new Date(now - 86400000 * 6).toISOString()
    },
    {
      id: 'demo-2',
      artist: 'System of a Down',
      title: 'Toxicity',
      format: 'CD',
      year: 2001,
      genre: 'Rock / Metal',
      subgenres: ['Alternative Metal'],
      label: 'American Recordings',
      condition: 'VG+ (Very Good+)',
      rating: 5,
      notes: text('demo.notes.toxicity'),
      tags: [text('demo.tag.classic'), text('demo.tag.energy')],
      addedAt: new Date(now - 86400000 * 5).toISOString()
    },
    {
      id: 'demo-3',
      artist: 'Ólafur Arnalds',
      title: 're:member',
      format: 'Vinyl',
      year: 2018,
      genre: text('demo.genre.neoclassical'),
      subgenres: ['Modern Classical', 'Electronic'],
      label: 'Mercury KX',
      condition: 'M (Mint)',
      rating: 5,
      notes: text('demo.notes.remember'),
      tags: [text('demo.tag.relaxation'), text('demo.tag.focus')],
      addedAt: new Date(now - 86400000 * 4).toISOString()
    },
    {
      id: 'demo-4',
      artist: 'Christian Löffler',
      title: 'Mare',
      format: 'Vinyl',
      year: 2016,
      genre: 'Electronic',
      subgenres: ['Melodic Techno', 'Deep House'],
      label: 'Ki Records',
      condition: 'NM (Near Mint)',
      rating: 4,
      notes: text('demo.notes.mare'),
      tags: [text('demo.tag.evening'), text('demo.tag.atmosphere')],
      addedAt: new Date(now - 86400000 * 3).toISOString()
    },
    {
      id: 'demo-5',
      artist: 'Miles Davis',
      title: 'Kind of Blue',
      format: 'Vinyl',
      year: 1959,
      genre: 'Jazz',
      subgenres: ['Modal Jazz'],
      label: 'Columbia',
      condition: 'NM (Near Mint)',
      rating: 5,
      notes: 'Reissue 180g Mono',
      tags: [text('demo.tag.classic'), text('demo.tag.evening')],
      addedAt: new Date(now - 86400000 * 2).toISOString()
    },
    {
      id: 'demo-6',
      artist: 'Daft Punk',
      title: 'Random Access Memories',
      format: 'CD',
      year: 2013,
      genre: 'Electronic',
      subgenres: ['Disco', 'Funk'],
      label: 'Columbia',
      condition: 'NM (Near Mint)',
      rating: 5,
      notes: text('demo.notes.ram'),
      tags: [text('demo.tag.favorite')],
      addedAt: new Date(now - 86400000 * 1).toISOString()
    }
  ].map(normalizeItem);

  catalog.items = demos;
  catalog.shelf.sections = [
    { id: 'sec-1', name: text('demo.section.vinyl'), itemIds: ['demo-1', 'demo-3', 'demo-4', 'demo-5'] },
    { id: 'sec-2', name: text('demo.section.cds'), itemIds: ['demo-2', 'demo-6'] }
  ];
  return catalog;
}
