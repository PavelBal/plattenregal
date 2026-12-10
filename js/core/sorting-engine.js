import { generateId } from '../schema.js';
import { t, formatLabel, sortingName, sortingDescription } from '../i18n/i18n.js';

// Fixed German collation in every app language (issue #24): the order of a sorting does not
// depend on the language.
const collator = new Intl.Collator('de', { numeric: true, sensitivity: 'base' });

function stripLeadingArticle(str) {
  return String(str || '').replace(/^(the|a|an|die|der|das)\s+/i, '').trim();
}

function compareByCriterion(a, b, criterion) {
  const dir = criterion.direction === 'desc' ? -1 : 1;
  const field = criterion.field;

  if (field === 'year' || field === 'rating') {
    const va = a[field] ?? (dir === 1 ? Number.MAX_SAFE_INTEGER : Number.MIN_SAFE_INTEGER);
    const vb = b[field] ?? (dir === 1 ? Number.MAX_SAFE_INTEGER : Number.MIN_SAFE_INTEGER);
    return (va - vb) * dir;
  }

  if (field === 'addedAt') {
    const ta = Date.parse(a.addedAt || '') || 0;
    const tb = Date.parse(b.addedAt || '') || 0;
    return (ta - tb) * dir;
  }

  const sa = field === 'artist' ? stripLeadingArticle(a.artist) : String(a[field] || '');
  const sb = field === 'artist' ? stripLeadingArticle(b.artist) : String(b[field] || '');
  return collator.compare(sa, sb) * dir;
}

export function sortItemsByCriteria(items, criteria = []) {
  const list = [...items];
  if (!criteria.length) return list;
  list.sort((a, b) => {
    for (const c of criteria) {
      const diff = compareByCriterion(a, b, c);
      if (diff !== 0) return diff;
    }
    return collator.compare(a.title, b.title);
  });
  return list;
}

// The group of an item as a language-neutral key: genre string, format value, decade number
// (null without a year), initial letter ('#' for others) or rating 0–5 (0: unrated).
function getGroupKey(item, groupBy) {
  switch (groupBy) {
    case 'genre':
      return item.genre || 'Sonstiges'; // normalizeItem()'s stored fallback genre
    case 'format':
      return item.format || 'Sonstiges'; // the stored format value
    case 'decade':
      return item.year ? Math.floor(item.year / 10) * 10 : null;
    case 'artistLetter': {
      const clean = stripLeadingArticle(item.artist);
      const ch = clean.charAt(0).toUpperCase();
      return /[A-ZÄÖÜ]/.test(ch) ? ch : '#';
    }
    case 'rating':
      return item.rating > 0 ? item.rating : 0;
    default:
      return null;
  }
}

function groupTitle(key, groupBy) {
  switch (groupBy) {
    case 'format':
      return formatLabel(key);
    case 'decade':
      return key === null ? t('group.noYear') : t('group.decade', { decade: key });
    case 'rating':
      return key > 0 ? t('group.rating', { stars: '★'.repeat(key), rating: key }) : t('group.unrated');
    default:
      return key;
  }
}

// Order of the groups: unrated first, then 5 to 1 stars; decades ascending, "no year" last;
// everything else by collation.
function compareGroupKeys(a, b, groupBy) {
  if (groupBy === 'rating') {
    if (a === 0 || b === 0) return a === 0 ? (b === 0 ? 0 : -1) : 1;
    return b - a;
  }
  if (groupBy === 'decade') {
    if (a === null || b === null) return a === null ? (b === null ? 0 : 1) : -1;
    return a - b;
  }
  return collator.compare(a, b);
}

function mediaCount(n) {
  return t('count.media', { count: n });
}

export function applySorting(catalog, sorting, filteredItems) {
  const itemMap = new Map(filteredItems.map((i) => [i.id, i]));
  const active = sorting || catalog.sortings[0];

  // 1. Physical shelf sorting ("Mein Regal")
  if (active.type === 'shelf') {
    const placed = new Set();
    const groups = [];

    for (const sec of catalog.shelf.sections) {
      const secItems = [];
      for (const id of sec.itemIds) {
        const item = itemMap.get(id);
        if (item) {
          secItems.push(item);
          placed.add(id);
        }
      }
      // Always show sections when no filter hides everything, or if section has items
      groups.push({
        id: sec.id,
        title: sec.name,
        subtitle: mediaCount(secItems.length),
        isShelfSection: true,
        items: secItems
      });
    }

    const unplaced = filteredItems.filter((i) => !placed.has(i.id));
    if (unplaced.length > 0) {
      groups.push({
        id: 'shelf-unplaced',
        title: t('shelf.unplaced.title'),
        subtitle: t('shelf.unplaced.subtitle'),
        isUnplaced: true,
        items: unplaced
      });
    }
    return groups;
  }

  // 2. Saved AI snapshot sorting
  if (active.type === 'ai') {
    const placed = new Set();
    const groups = [];

    for (const g of (active.groups || [])) {
      const gItems = [];
      for (const id of (g.itemIds || [])) {
        const item = itemMap.get(id);
        if (item) {
          gItems.push(item);
          placed.add(id);
        }
      }
      if (gItems.length > 0) {
        groups.push({
          id: g.id,
          title: g.title,
          subtitle: g.rationale || '',
          items: gItems
        });
      }
    }

    const unplaced = filteredItems.filter((i) => !placed.has(i.id));
    if (unplaced.length > 0) {
      groups.push({
        id: 'ai-unplaced',
        title: t('ai.unplaced.title'),
        subtitle: t('ai.unplaced.subtitle'),
        isUnplaced: true,
        items: unplaced
      });
    }
    return groups;
  }

  // 3. Rule-based sorting
  const criteria = active.criteria || [{ field: 'artist', direction: 'asc' }];
  const groupBy = active.groupBy || 'none';

  if (groupBy === 'none') {
    return [
      {
        id: 'all',
        title: sortingName(active),
        subtitle: sortingDescription(active),
        hideHeader: true,
        items: sortItemsByCriteria(filteredItems, criteria)
      }
    ];
  }

  const buckets = new Map();
  for (const item of filteredItems) {
    const key = getGroupKey(item, groupBy);
    if (!buckets.has(key)) buckets.set(key, []);
    buckets.get(key).push(item);
  }

  const sortedKeys = [...buckets.keys()].sort((a, b) => compareGroupKeys(a, b, groupBy));

  return sortedKeys.map((key) => ({
    id: `grp-${key}`,
    title: groupTitle(key, groupBy),
    subtitle: mediaCount(buckets.get(key).length),
    items: sortItemsByCriteria(buckets.get(key), criteria)
  }));
}

export function convertSortingToShelfSections(catalog, sorting) {
  const groups = applySorting(catalog, sorting, catalog.items);
  const nonEmpty = groups.filter((g) => g.items.length > 0);
  if (nonEmpty.length === 0) {
    return [{ id: generateId('sec'), name: t('shelf.firstSection'), itemIds: [] }];
  }
  return nonEmpty.map((g, idx) => ({
    id: generateId(`sec${idx + 1}`),
    name: g.hideHeader ? t('shelf.firstSectionOf', { name: sortingName(sorting) }) : g.title,
    itemIds: g.items.map((i) => i.id)
  }));
}
