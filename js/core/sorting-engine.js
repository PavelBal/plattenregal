import { generateId } from '../schema.js';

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

function getGroupKey(item, groupBy) {
  switch (groupBy) {
    case 'genre':
      return item.genre || 'Sonstiges';
    case 'format':
      return item.format || 'Sonstiges';
    case 'decade':
      return item.year ? `${Math.floor(item.year / 10) * 10}er` : 'Ohne Jahr';
    case 'artistLetter': {
      const clean = stripLeadingArticle(item.artist);
      const ch = clean.charAt(0).toUpperCase();
      return /[A-ZÄÖÜ]/.test(ch) ? ch : '#';
    }
    case 'rating':
      return item.rating > 0 ? `${'★'.repeat(item.rating)} (${item.rating}/5)` : 'Unbewertet';
    default:
      return null;
  }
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
        subtitle: `${secItems.length} ${secItems.length === 1 ? 'Medium' : 'Medien'}`,
        isShelfSection: true,
        items: secItems
      });
    }

    const unplaced = filteredItems.filter((i) => !placed.has(i.id));
    if (unplaced.length > 0) {
      groups.push({
        id: 'shelf-unplaced',
        title: 'Noch nicht im Regal einsortiert',
        subtitle: 'Über „Regal bearbeiten“ einem Fach zuweisen',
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
        title: 'Neu hinzugefügt (nicht in dieser KI-Sortierung)',
        subtitle: 'Nach dem Erstellen dieser Sortierung hinzugefügt',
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
        title: active.name,
        subtitle: active.description || '',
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

  const sortedKeys = [...buckets.keys()].sort((a, b) => {
    if (groupBy === 'rating') return collator.compare(b, a);
    if (a === 'Ohne Jahr' || a === 'Unbewertet') return 1;
    if (b === 'Ohne Jahr' || b === 'Unbewertet') return -1;
    return collator.compare(a, b);
  });

  return sortedKeys.map((key) => ({
    id: `grp-${key}`,
    title: key,
    subtitle: `${buckets.get(key).length} ${buckets.get(key).length === 1 ? 'Medium' : 'Medien'}`,
    items: sortItemsByCriteria(buckets.get(key), criteria)
  }));
}

export function convertSortingToShelfSections(catalog, sorting) {
  const groups = applySorting(catalog, sorting, catalog.items);
  const nonEmpty = groups.filter((g) => g.items.length > 0);
  if (nonEmpty.length === 0) {
    return [{ id: generateId('sec'), name: 'Fach 1', itemIds: [] }];
  }
  return nonEmpty.map((g, idx) => ({
    id: generateId(`sec${idx + 1}`),
    name: g.hideHeader ? `Fach 1 – ${sorting.name}` : g.title,
    itemIds: g.items.map((i) => i.id)
  }));
}
