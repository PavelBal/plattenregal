import { FORMAT_OPTIONS, generateId, normalizeItem } from '../schema.js';
import { t, confidenceLabel } from '../i18n/i18n.js';
import { compressImageFile, searchOfficialCovers } from '../services/cover-service.js';
import { analyzeCoverImage, collectionGenres } from '../services/gemini-service.js';
import { escapeHtml } from './catalog-view.js';

export function setupMediaModal({
  getState,
  resolveCoverUrl,
  onSaveItem,
  onDeleteItem,
  notify
}) {
  const dialog = document.getElementById('media-modal');
  const form = document.getElementById('media-form');
  const titleEl = document.getElementById('media-modal-title');
  const previewBox = document.getElementById('media-cover-preview');
  const photoInput = document.getElementById('media-photo-input');
  const btnAiAnalyze = document.getElementById('btn-ai-analyze');
  const btnSearchCover = document.getElementById('btn-search-cover');
  const btnRemoveCover = document.getElementById('btn-remove-cover');
  const btnDelete = document.getElementById('btn-delete-media');
  const aiStatus = document.getElementById('media-ai-status');
  const coverResults = document.getElementById('cover-search-results');
  const shelfSelect = document.getElementById('field-shelf-section');

  // What this edit does to the cover. The item's cover fields are not part of the draft: a sync
  // may upload the photo and set its Drive ID while the editor is open.
  let draftCoverState = {
    coverUrl: '', // the official cover chosen in this edit (or the existing one)
    pendingPhoto: null, // { blob, dataUrl, base64, mimeType }
    removedCover: false,
    officialChosen: false
  };

  function renderPreview(src) {
    if (src) {
      previewBox.innerHTML = `<img src="${escapeHtml(src)}" alt="${escapeHtml(t('media.coverPreview'))}" />`;
      btnRemoveCover.hidden = false;
    } else {
      previewBox.innerHTML = `<div class="cover-placeholder">${escapeHtml(t('media.noCover'))}</div>`;
      btnRemoveCover.hidden = true;
    }
  }

  // The nodes this editor renders, before it is first opened and after a language switch.
  function retranslate() {
    if (dialog.open) return; // cannot happen: Settings, where the language is chosen, is closed meanwhile
    titleEl.textContent = t('media.titleNew');
    renderPreview(null);
  }
  retranslate();

  function populateShelfSelect(catalog, itemId) {
    let currentSecId = '';
    if (itemId) {
      const found = catalog.shelf.sections.find((s) => s.itemIds.includes(itemId));
      if (found) currentSecId = found.id;
    } else if (catalog.shelf.sections.length > 0) {
      currentSecId = catalog.shelf.sections[0].id;
    }

    shelfSelect.innerHTML =
      `<option value="">${escapeHtml(t('media.notInShelf'))}</option>` +
      catalog.shelf.sections
        .map((s) => `<option value="${escapeHtml(s.id)}">${escapeHtml(s.name)}</option>`)
        .join('');
    shelfSelect.value = currentSecId;
  }

  async function open(itemId = null) {
    const { catalog } = getState();
    const existing = itemId ? catalog.items.find((i) => i.id === itemId) : null;

    form.reset();
    photoInput.value = '';
    aiStatus.textContent = '';
    coverResults.hidden = true;
    coverResults.innerHTML = '';

    draftCoverState = {
      coverUrl: existing?.coverUrl || '',
      pendingPhoto: null,
      removedCover: false,
      officialChosen: false
    };
    btnAiAnalyze.disabled = true;

    if (existing) {
      titleEl.textContent = t('media.titleEdit');
      document.getElementById('field-id').value = existing.id;
      document.getElementById('field-artist').value = existing.artist;
      document.getElementById('field-title').value = existing.title;
      document.getElementById('field-format').value = existing.format;
      document.getElementById('field-year').value = existing.year ?? '';
      document.getElementById('field-rating').value = String(existing.rating || 0);
      document.getElementById('field-genre').value = existing.genre;
      document.getElementById('field-subgenres').value = existing.subgenres.join(', ');
      document.getElementById('field-label').value = existing.label;
      document.getElementById('field-catalog-number').value = existing.catalogNumber;
      document.getElementById('field-condition').value = existing.condition;
      document.getElementById('field-tags').value = existing.tags.join(', ');
      document.getElementById('field-notes').value = existing.notes;
      btnDelete.hidden = false;

      const resolved = await resolveCoverUrl(existing);
      renderPreview(resolved);
    } else {
      titleEl.textContent = t('media.titleNew');
      document.getElementById('field-id').value = '';
      document.getElementById('field-format').value = 'Vinyl';
      document.getElementById('field-rating').value = '0';
      btnDelete.hidden = true;
      renderPreview(null);
    }

    populateShelfSelect(catalog, existing?.id || null);
    dialog.showModal();
  }

  photoInput.addEventListener('change', async () => {
    const file = photoInput.files?.[0];
    if (!file) return;
    try {
      aiStatus.textContent = t('media.status.compressing');
      const compressed = await compressImageFile(file, 640, 0.8);
      // Without a usable photo nothing changes: the previous cover and intent stay.
      if (!(compressed?.blob instanceof Blob) || compressed.blob.size === 0) {
        throw new Error(t('media.error.photoUnusable'));
      }
      draftCoverState.pendingPhoto = compressed;
      draftCoverState.coverUrl = '';
      draftCoverState.removedCover = false;
      draftCoverState.officialChosen = false;
      renderPreview(compressed.dataUrl);
      btnAiAnalyze.disabled = false;
      aiStatus.textContent = t('media.status.photoReady', { size: Math.round(compressed.blob.size / 1024) });
    } catch (err) {
      aiStatus.textContent = err.message;
    }
  });

  btnAiAnalyze.addEventListener('click', async () => {
    if (!draftCoverState.pendingPhoto) return;
    const { settings, catalog } = getState();
    if (!settings.geminiApiKey) {
      notify(t('common.needGeminiKey'), 'error');
      return;
    }

    btnAiAnalyze.disabled = true;
    aiStatus.textContent = t('media.status.analyzing');
    try {
      const info = await analyzeCoverImage({
        apiKey: settings.geminiApiKey,
        model: settings.geminiModel,
        base64: draftCoverState.pendingPhoto.base64,
        mimeType: draftCoverState.pendingPhoto.mimeType,
        existingGenres: collectionGenres(catalog.items)
      });

      if (info.artist) document.getElementById('field-artist').value = info.artist;
      if (info.title) document.getElementById('field-title').value = info.title;
      if (info.format && FORMAT_OPTIONS.includes(info.format)) {
        document.getElementById('field-format').value = info.format;
      }
      if (info.year) document.getElementById('field-year').value = info.year;
      if (info.genre) document.getElementById('field-genre').value = info.genre;
      if (Array.isArray(info.subgenres) && info.subgenres.length) {
        document.getElementById('field-subgenres').value = info.subgenres.join(', ');
      }
      if (info.label) document.getElementById('field-label').value = info.label;
      if (info.catalogNumber) document.getElementById('field-catalog-number').value = info.catalogNumber;
      if (info.notes && !document.getElementById('field-notes').value) {
        document.getElementById('field-notes').value = info.notes;
      }

      aiStatus.textContent = t('media.status.recognized', { confidence: confidenceLabel(info.confidence) });
      notify(t('media.recognizedToast'), 'success');
    } catch (err) {
      aiStatus.textContent = err.message;
      notify(err.message, 'error');
    } finally {
      btnAiAnalyze.disabled = false;
    }
  });

  btnSearchCover.addEventListener('click', async () => {
    const artist = document.getElementById('field-artist').value.trim();
    const title = document.getElementById('field-title').value.trim();
    if (!artist && !title) {
      notify(t('media.error.searchNeedsText'), 'error');
      return;
    }

    btnSearchCover.disabled = true;
    coverResults.hidden = false;
    coverResults.innerHTML = `<p class="hint-text" style="grid-column:1/-1;">${escapeHtml(t('media.status.searchingCovers'))}</p>`;

    try {
      const hits = await searchOfficialCovers(artist, title);
      if (!hits.length) {
        coverResults.innerHTML = `<p class="hint-text" style="grid-column:1/-1;">${escapeHtml(t('media.status.noCovers'))}</p>`;
      } else {
        coverResults.innerHTML = hits
          .map(
            (h, idx) => `
            <button type="button" class="cover-result-btn" data-hit-idx="${idx}" title="${escapeHtml(h.artist)} – ${escapeHtml(h.title)} (${escapeHtml(h.source)})">
              <img src="${escapeHtml(h.thumbUrl)}" alt="" loading="lazy" />
              <div class="cover-result-caption">${escapeHtml(h.title || h.artist)}</div>
            </button>`
          )
          .join('');

        coverResults.querySelectorAll('.cover-result-btn').forEach((btn) => {
          btn.addEventListener('click', () => {
            const hit = hits[Number(btn.dataset.hitIdx)];
            draftCoverState.coverUrl = hit.coverUrl;
            draftCoverState.pendingPhoto = null;
            draftCoverState.removedCover = false;
            draftCoverState.officialChosen = true;
            renderPreview(hit.coverUrl);
            if (!document.getElementById('field-year').value && hit.year) {
              document.getElementById('field-year').value = hit.year;
            }
            if (!document.getElementById('field-genre').value && hit.genre) {
              document.getElementById('field-genre').value = hit.genre;
            }
            coverResults.hidden = true;
            aiStatus.textContent = t('media.status.officialChosen', { source: hit.source });
          });
        });
      }
    } finally {
      btnSearchCover.disabled = false;
    }
  });

  btnRemoveCover.addEventListener('click', () => {
    draftCoverState.coverUrl = '';
    draftCoverState.pendingPhoto = null;
    draftCoverState.removedCover = true;
    draftCoverState.officialChosen = false;
    renderPreview(null);
    btnAiAnalyze.disabled = true;
  });

  btnDelete.addEventListener('click', async () => {
    const id = document.getElementById('field-id').value;
    if (!id) return;
    if (!confirm(t('media.confirmDelete'))) return;
    await onDeleteItem(id);
    dialog.close();
  });

  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    const { catalog } = getState();
    const existingId = document.getElementById('field-id').value;
    const existing = existingId ? catalog.items.find((i) => i.id === existingId) : null;
    const id = existingId || generateId('med');
    // The editor sends its intent, not the cover fields: main.js fills those from the catalog item
    // as it is at save time (a sync may have set a Drive ID while the editor was open).
    const coverIntent = draftCoverState.pendingPhoto?.blob ? 'photo'
      : draftCoverState.officialChosen ? 'official'
        : draftCoverState.removedCover ? 'remove'
          : 'keep';
    const { coverUrl: _u, coverDriveFileId: _d, hasLocalCover: _h, coverUpdatedAt: _v, ...existingRest } = existing || {};

    const item = normalizeItem({
      ...existingRest,
      id,
      artist: document.getElementById('field-artist').value,
      title: document.getElementById('field-title').value,
      format: document.getElementById('field-format').value,
      year: document.getElementById('field-year').value,
      rating: document.getElementById('field-rating').value,
      // An empty genre is stored in the app language of this moment ("Sonstiges" / "Other", Q56);
      // normalizeItem()'s own fallback stays German for loading and migrating.
      genre: document.getElementById('field-genre').value.trim() || t('media.genreEmpty'),
      subgenres: document.getElementById('field-subgenres').value,
      label: document.getElementById('field-label').value,
      catalogNumber: document.getElementById('field-catalog-number').value,
      condition: document.getElementById('field-condition').value,
      tags: document.getElementById('field-tags').value,
      notes: document.getElementById('field-notes').value,
      coverUrl: coverIntent === 'official' ? draftCoverState.coverUrl : '',
      coverDriveFileId: null,
      hasLocalCover: coverIntent === 'photo',
      updatedAt: new Date().toISOString()
    });

    await onSaveItem({
      item,
      isNew: !existing,
      targetShelfSectionId: shelfSelect.value,
      pendingPhotoBlob: draftCoverState.pendingPhoto?.blob || null,
      coverIntent
    });

    dialog.close();
  });

  // A photo that arrived after the editor opened (a retried download): shown when the editor still
  // shows that item and this edit has not changed its cover.
  function showArrivedCover(itemId, src) {
    if (!dialog.open || document.getElementById('field-id').value !== itemId) return;
    if (draftCoverState.pendingPhoto || draftCoverState.removedCover || draftCoverState.officialChosen) return;
    renderPreview(src);
  }

  return { open, showArrivedCover, retranslate };
}
