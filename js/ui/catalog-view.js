export function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export function renderSortingsBar({ catalog, activeSortingId, onSelectSorting }) {
  const container = document.getElementById('sortings-pills');
  const descEl = document.getElementById('active-sorting-desc');
  const active = catalog.sortings.find((s) => s.id === activeSortingId) || catalog.sortings[0];

  container.innerHTML = catalog.sortings
    .map((s) => {
      const icon = s.type === 'shelf' ? '🗄 ' : s.type === 'ai' ? '✦ ' : '';
      const activeClass = s.id === active.id ? ' active' : '';
      const typeClass = ` type-${s.type}`;
      return `<button type="button" class="sort-pill${activeClass}${typeClass}" data-sort-id="${escapeHtml(s.id)}">${icon}${escapeHtml(s.name)}</button>`;
    })
    .join('');

  container.querySelectorAll('.sort-pill').forEach((btn) => {
    btn.addEventListener('click', () => onSelectSorting(btn.dataset.sortId));
  });

  descEl.textContent = active.description || '';
}

export function renderGenreFilterOptions(items, currentGenre) {
  const select = document.getElementById('genre-filter');
  const genres = [...new Set(items.map((i) => i.genre).filter(Boolean))].sort((a, b) =>
    a.localeCompare(b, 'de', { sensitivity: 'base' })
  );

  select.innerHTML = `<option value="all">Alle Genres</option>` +
    genres.map((g) => `<option value="${escapeHtml(g)}">${escapeHtml(g)}</option>`).join('');

  select.value = genres.includes(currentGenre) ? currentGenre : 'all';
}

export function renderCatalog({
  catalog,
  groups,
  viewMode,
  isFiltered,
  resolveCoverUrl,
  onOpenItem,
  onOpenAdd,
  onLoadDemo,
  onOpenShelfEditor
}) {
  const root = document.getElementById('catalog-root');
  const stats = document.getElementById('catalog-stats');

  const vinylCount = catalog.items.filter((i) => i.format === 'Vinyl').length;
  const cdCount = catalog.items.filter((i) => i.format === 'CD').length;
  stats.textContent = `${catalog.items.length} Medien (${vinylCount} Vinyl · ${cdCount} CD)`;

  if (catalog.items.length === 0) {
    root.innerHTML = `
      <div class="empty-state">
        <h3>Dein Plattenregal ist noch leer</h3>
        <p>Fotografiere deine erste CD oder Schallplatte, importiere eine bestehende JSON-Datei oder lade zum Testen die Demo-Sammlung.</p>
        <div class="empty-actions">
          <button type="button" class="btn btn-primary" id="empty-add-btn">+ Erstes Medium hinzufügen</button>
          <button type="button" class="btn btn-secondary" id="empty-demo-btn">Demo-Sammlung laden</button>
        </div>
      </div>
    `;
    root.querySelector('#empty-add-btn')?.addEventListener('click', onOpenAdd);
    root.querySelector('#empty-demo-btn')?.addEventListener('click', onLoadDemo);
    return;
  }

  const totalVisible = groups.reduce((acc, g) => acc + g.items.length, 0);
  if (totalVisible === 0) {
    root.innerHTML = `
      <div class="empty-state">
        <h3>Keine Treffer für deine Filter</h3>
        <p>Passe Suchbegriff, Format oder Genre an.</p>
      </div>
    `;
    return;
  }

  const sectionsHtml = groups
    .filter((g) => !isFiltered || g.items.length > 0)
    .map((group) => {
      const headerHtml = group.hideHeader
        ? ''
        : `
          <div class="group-header">
            <div>
              <h2 class="group-title">${escapeHtml(group.title)}</h2>
              ${group.subtitle ? `<p class="group-subtitle">${escapeHtml(group.subtitle)}</p>` : ''}
            </div>
            <span class="group-count">${group.items.length}</span>
          </div>
        `;

      if (group.items.length === 0) {
        return `
          <div class="catalog-group">
            ${headerHtml}
            <p class="hint-text">Dieses Fach ist aktuell leer. <button type="button" class="btn btn-ghost btn-sm js-open-shelf">Regal bearbeiten</button></p>
          </div>
        `;
      }

      const itemsHtml = viewMode === 'list'
        ? `<div class="media-list">${group.items.map((item, idx) => renderListRow(item, idx, group.isShelfSection)).join('')}</div>`
        : `<div class="media-grid">${group.items.map((item, idx) => renderGridCard(item, idx, group.isShelfSection)).join('')}</div>`;

      return `<div class="catalog-group">${headerHtml}${itemsHtml}</div>`;
    })
    .join('');

  root.innerHTML = sectionsHtml;

  // Bind click events
  root.querySelectorAll('[data-item-id]').forEach((el) => {
    el.addEventListener('click', () => onOpenItem(el.dataset.itemId));
  });
  root.querySelectorAll('.js-open-shelf').forEach((btn) => {
    btn.addEventListener('click', onOpenShelfEditor);
  });

  // Lazily resolve covers (official URL, local cache, or Google Drive private file)
  root.querySelectorAll('[data-cover-item]').forEach(async (holder) => {
    const id = holder.dataset.coverItem;
    const item = catalog.items.find((i) => i.id === id);
    if (!item) return;
    const src = await resolveCoverUrl(item);
    if (src && holder.isConnected) holder.innerHTML = coverImageHtml(item, src);
  });
}

function coverImageHtml(item, src) {
  return `<img src="${escapeHtml(src)}" alt="${escapeHtml(item.artist)} – ${escapeHtml(item.title)}" loading="lazy" />`;
}

// Shows an own photo that arrived after the render (a retried download) in the item's cover slots
// that still show the fallback. Slots with an image are switched by the caller.
export function fillEmptyCoverSlots(item, src) {
  document.querySelectorAll('#catalog-root [data-cover-item]').forEach((holder) => {
    if (holder.dataset.coverItem === item.id && !holder.querySelector('img')) {
      holder.innerHTML = coverImageHtml(item, src);
    }
  });
}

function renderGridCard(item, idx, showShelfIndex) {
  const stars = item.rating > 0 ? '★'.repeat(item.rating) : '';
  return `
    <article class="media-card" data-item-id="${escapeHtml(item.id)}" tabindex="0">
      <div class="media-cover-wrap">
        <div class="cover-slot" data-cover-item="${escapeHtml(item.id)}" style="width:100%;height:100%;">
          <div class="cover-fallback">
            <div class="cover-fallback-disc"></div>
            <span>${escapeHtml(item.artist)}</span>
          </div>
        </div>
        <span class="media-badge badge-${escapeHtml(item.format)}">${escapeHtml(item.format)}</span>
        ${showShelfIndex ? `<span class="shelf-pos-badge">#${idx + 1}</span>` : ''}
      </div>
      <div class="media-card-body">
        <div class="media-title" title="${escapeHtml(item.title)}">${escapeHtml(item.title)}</div>
        <div class="media-artist" title="${escapeHtml(item.artist)}">${escapeHtml(item.artist)}</div>
        <div class="media-meta">
          <span>${escapeHtml(item.genre)}${item.year ? ` · ${item.year}` : ''}</span>
          <span>${stars}</span>
        </div>
      </div>
    </article>
  `;
}

function renderListRow(item, idx, showShelfIndex) {
  return `
    <article class="media-row" data-item-id="${escapeHtml(item.id)}" tabindex="0">
      <div class="media-row-thumb" data-cover-item="${escapeHtml(item.id)}">
        <div class="cover-fallback" style="padding:0;"><div class="cover-fallback-disc" style="width:26px;height:26px;"></div></div>
      </div>
      <div style="min-width:0;">
        <div class="media-title">${showShelfIndex ? `<span style="color:var(--text-muted);font-weight:500;">#${idx + 1} </span>` : ''}${escapeHtml(item.title)}</div>
        <div class="media-artist">${escapeHtml(item.artist)}</div>
      </div>
      <div class="row-genre" style="font-size:0.82rem;color:var(--text-muted);overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">
        ${escapeHtml(item.genre)}
      </div>
      <div><span class="pill-inline pill-${escapeHtml(item.format)}">${escapeHtml(item.format)}</span></div>
      <div class="row-year" style="font-size:0.82rem;color:var(--text-muted);text-align:right;">${item.year || '–'}</div>
    </article>
  `;
}
