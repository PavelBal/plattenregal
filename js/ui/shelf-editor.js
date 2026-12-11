import { generateId } from '../schema.js';
import { convertSortingToShelfSections } from '../core/sorting-engine.js';
import { escapeHtml } from './catalog-view.js';
import { t, formatLabel, sortingName } from '../i18n/i18n.js';

export function setupShelfEditor({ getState, onUpdateShelf, notify }) {
  const dialog = document.getElementById('shelf-modal');
  const container = document.getElementById('shelf-editor-sections');
  const newSecInput = document.getElementById('new-section-name');
  const btnAddSec = document.getElementById('btn-add-section');
  const adoptSelect = document.getElementById('adopt-sorting-select');
  const btnAdopt = document.getElementById('btn-adopt-sorting');

  let draggedItemId = null;

  function populateAdoptSelect(catalog) {
    const candidates = catalog.sortings.filter((s) => s.type !== 'shelf');
    adoptSelect.innerHTML = candidates
      .map((s) => `<option value="${escapeHtml(s.id)}">${s.type === 'ai' ? '✦ ' : ''}${escapeHtml(sortingName(s))}</option>`)
      .join('');
  }

  function render() {
    const { catalog } = getState();
    populateAdoptSelect(catalog);

    const itemMap = new Map(catalog.items.map((i) => [i.id, i]));
    const placed = new Set();
    catalog.shelf.sections.forEach((s) => s.itemIds.forEach((id) => placed.add(id)));
    const unplacedItems = catalog.items.filter((i) => !placed.has(i.id));

    const sectionOptions = catalog.shelf.sections
      .map((s) => `<option value="${escapeHtml(s.id)}">${escapeHtml(s.name)}</option>`)
      .join('');

    const sectionsHtml = catalog.shelf.sections
      .map((sec, secIdx) => {
        const rowsHtml = sec.itemIds
          .map((id, idx) => {
            const item = itemMap.get(id);
            if (!item) return '';
            return `
              <div class="shelf-item-row" draggable="true" data-item-id="${escapeHtml(id)}" data-sec-id="${escapeHtml(sec.id)}">
                <span class="shelf-item-pos">#${idx + 1}</span>
                <div class="shelf-item-label">
                  <strong>${escapeHtml(item.artist)}</strong> – ${escapeHtml(item.title)}
                  <span class="pill-inline pill-${escapeHtml(item.format)}">${escapeHtml(formatLabel(item.format))}</span>
                </div>
                <div class="shelf-item-controls">
                  <button type="button" class="btn btn-ghost btn-sm js-item-up" data-sec-id="${escapeHtml(sec.id)}" data-item-id="${escapeHtml(id)}" ${idx === 0 ? 'disabled' : ''} title="${escapeHtml(t('shelf.editor.itemUp'))}">↑</button>
                  <button type="button" class="btn btn-ghost btn-sm js-item-down" data-sec-id="${escapeHtml(sec.id)}" data-item-id="${escapeHtml(id)}" ${idx === sec.itemIds.length - 1 ? 'disabled' : ''} title="${escapeHtml(t('shelf.editor.itemDown'))}">↓</button>
                  <select class="select select-sm js-item-move-sec" data-from-sec="${escapeHtml(sec.id)}" data-item-id="${escapeHtml(id)}" aria-label="${escapeHtml(t('shelf.editor.moveItem'))}">
                    ${sectionOptions}
                    <option value="__unplaced__">${escapeHtml(t('shelf.editor.removeItem'))}</option>
                  </select>
                </div>
              </div>
            `;
          })
          .join('');

        return `
          <div class="shelf-sec-card" data-drop-sec="${escapeHtml(sec.id)}">
            <div class="shelf-sec-header">
              <input type="text" class="input shelf-sec-name-input js-sec-rename" data-sec-id="${escapeHtml(sec.id)}" value="${escapeHtml(sec.name)}" aria-label="${escapeHtml(t('shelf.editor.sectionName'))}" />
              <button type="button" class="btn btn-ghost btn-sm js-sec-up" data-sec-idx="${secIdx}" ${secIdx === 0 ? 'disabled' : ''} title="${escapeHtml(t('shelf.editor.sectionUp'))}">↑</button>
              <button type="button" class="btn btn-ghost btn-sm js-sec-down" data-sec-idx="${secIdx}" ${secIdx === catalog.shelf.sections.length - 1 ? 'disabled' : ''} title="${escapeHtml(t('shelf.editor.sectionDown'))}">↓</button>
              <button type="button" class="btn btn-danger btn-sm js-sec-del" data-sec-id="${escapeHtml(sec.id)}" ${catalog.shelf.sections.length <= 1 ? 'disabled' : ''} title="${escapeHtml(t('shelf.editor.sectionDelete'))}">✕</button>
            </div>
            <div class="shelf-items-dropzone" data-drop-sec="${escapeHtml(sec.id)}">
              ${rowsHtml || `<p class="hint-text">${escapeHtml(t('shelf.editor.sectionEmpty'))}</p>`}
            </div>
          </div>
        `;
      })
      .join('');

    const unplacedHtml = unplacedItems.length
      ? `
        <div class="shelf-sec-card">
          <div class="shelf-sec-header">
            <strong>${escapeHtml(t('shelf.editor.unplaced', { count: unplacedItems.length }))}</strong>
          </div>
          <div class="shelf-items-dropzone">
            ${unplacedItems
              .map(
                (item) => `
                <div class="shelf-item-row" draggable="true" data-item-id="${escapeHtml(item.id)}" data-sec-id="__unplaced__">
                  <div class="shelf-item-label">
                    <strong>${escapeHtml(item.artist)}</strong> – ${escapeHtml(item.title)}
                    <span class="pill-inline pill-${escapeHtml(item.format)}">${escapeHtml(formatLabel(item.format))}</span>
                  </div>
                  <div class="shelf-item-controls">
                    <select class="select select-sm js-unplaced-assign" data-item-id="${escapeHtml(item.id)}">
                      <option value="">${escapeHtml(t('shelf.editor.assign'))}</option>
                      ${sectionOptions}
                    </select>
                  </div>
                </div>
              `
              )
              .join('')}
          </div>
        </div>
      `
      : '';

    container.innerHTML = sectionsHtml + unplacedHtml;

    // Set current values on move dropdowns
    container.querySelectorAll('.js-item-move-sec').forEach((sel) => {
      sel.value = sel.dataset.fromSec;
    });

    bindSectionEvents();
  }

  function mutateShelf(mutator) {
    const { catalog } = getState();
    const cloned = catalog.shelf.sections.map((s) => ({ ...s, itemIds: [...s.itemIds] }));
    mutator(cloned);
    onUpdateShelf(cloned);
    render();
  }

  function bindSectionEvents() {
    // Rename section
    container.querySelectorAll('.js-sec-rename').forEach((input) => {
      input.addEventListener('change', () => {
        const name = input.value.trim();
        if (!name) return;
        mutateShelf((secs) => {
          const sec = secs.find((s) => s.id === input.dataset.secId);
          if (sec) sec.name = name;
        });
      });
    });

    // Move section up/down
    container.querySelectorAll('.js-sec-up').forEach((btn) => {
      btn.addEventListener('click', () => {
        const idx = Number(btn.dataset.secIdx);
        if (idx <= 0) return;
        mutateShelf((secs) => {
          [secs[idx - 1], secs[idx]] = [secs[idx], secs[idx - 1]];
        });
      });
    });

    container.querySelectorAll('.js-sec-down').forEach((btn) => {
      btn.addEventListener('click', () => {
        const idx = Number(btn.dataset.secIdx);
        mutateShelf((secs) => {
          if (idx >= secs.length - 1) return;
          [secs[idx], secs[idx + 1]] = [secs[idx + 1], secs[idx]];
        });
      });
    });

    // Delete section (items become unplaced)
    container.querySelectorAll('.js-sec-del').forEach((btn) => {
      btn.addEventListener('click', () => {
        const id = btn.dataset.secId;
        if (!confirm(t('shelf.editor.confirmDelete'))) return;
        mutateShelf((secs) => {
          const idx = secs.findIndex((s) => s.id === id);
          if (idx !== -1 && secs.length > 1) secs.splice(idx, 1);
        });
      });
    });

    // Item up / down
    container.querySelectorAll('.js-item-up').forEach((btn) => {
      btn.addEventListener('click', () => {
        mutateShelf((secs) => {
          const sec = secs.find((s) => s.id === btn.dataset.secId);
          if (!sec) return;
          const idx = sec.itemIds.indexOf(btn.dataset.itemId);
          if (idx > 0) [sec.itemIds[idx - 1], sec.itemIds[idx]] = [sec.itemIds[idx], sec.itemIds[idx - 1]];
        });
      });
    });

    container.querySelectorAll('.js-item-down').forEach((btn) => {
      btn.addEventListener('click', () => {
        mutateShelf((secs) => {
          const sec = secs.find((s) => s.id === btn.dataset.secId);
          if (!sec) return;
          const idx = sec.itemIds.indexOf(btn.dataset.itemId);
          if (idx !== -1 && idx < sec.itemIds.length - 1) {
            [sec.itemIds[idx], sec.itemIds[idx + 1]] = [sec.itemIds[idx + 1], sec.itemIds[idx]];
          }
        });
      });
    });

    // Move item between sections
    container.querySelectorAll('.js-item-move-sec').forEach((sel) => {
      sel.addEventListener('change', () => {
        const itemId = sel.dataset.itemId;
        const targetId = sel.value;
        mutateShelf((secs) => {
          secs.forEach((s) => {
            s.itemIds = s.itemIds.filter((id) => id !== itemId);
          });
          if (targetId !== '__unplaced__') {
            const target = secs.find((s) => s.id === targetId);
            if (target) target.itemIds.push(itemId);
          }
        });
      });
    });

    // Assign unplaced item
    container.querySelectorAll('.js-unplaced-assign').forEach((sel) => {
      sel.addEventListener('change', () => {
        if (!sel.value) return;
        const itemId = sel.dataset.itemId;
        const targetId = sel.value;
        mutateShelf((secs) => {
          const target = secs.find((s) => s.id === targetId);
          if (target && !target.itemIds.includes(itemId)) target.itemIds.push(itemId);
        });
      });
    });

    // Desktop Drag & Drop
    container.querySelectorAll('.shelf-item-row[draggable="true"]').forEach((row) => {
      row.addEventListener('dragstart', (e) => {
        draggedItemId = row.dataset.itemId;
        row.classList.add('dragging');
        e.dataTransfer.effectAllowed = 'move';
        e.dataTransfer.setData('text/plain', draggedItemId);
      });
      row.addEventListener('dragend', () => {
        row.classList.remove('dragging');
        draggedItemId = null;
        container.querySelectorAll('.drag-over').forEach((el) => el.classList.remove('drag-over'));
      });
      row.addEventListener('dragover', (e) => {
        e.preventDefault();
      });
      row.addEventListener('drop', (e) => {
        e.preventDefault();
        e.stopPropagation();
        const itemId = draggedItemId || e.dataTransfer.getData('text/plain');
        const targetSecId = row.dataset.secId;
        const targetItemId = row.dataset.itemId;
        if (!itemId || !targetSecId || targetSecId === '__unplaced__' || itemId === targetItemId) return;

        mutateShelf((secs) => {
          secs.forEach((s) => {
            s.itemIds = s.itemIds.filter((id) => id !== itemId);
          });
          const sec = secs.find((s) => s.id === targetSecId);
          if (!sec) return;
          const idx = sec.itemIds.indexOf(targetItemId);
          sec.itemIds.splice(idx === -1 ? sec.itemIds.length : idx, 0, itemId);
        });
      });
    });

    container.querySelectorAll('.shelf-sec-card[data-drop-sec]').forEach((card) => {
      card.addEventListener('dragover', (e) => {
        e.preventDefault();
        card.classList.add('drag-over');
      });
      card.addEventListener('dragleave', () => card.classList.remove('drag-over'));
      card.addEventListener('drop', (e) => {
        e.preventDefault();
        card.classList.remove('drag-over');
        const itemId = draggedItemId || e.dataTransfer.getData('text/plain');
        const targetSecId = card.dataset.dropSec;
        if (!itemId || !targetSecId) return;

        mutateShelf((secs) => {
          secs.forEach((s) => {
            s.itemIds = s.itemIds.filter((id) => id !== itemId);
          });
          const sec = secs.find((s) => s.id === targetSecId);
          if (sec) sec.itemIds.push(itemId);
        });
      });
    });
  }

  btnAddSec.addEventListener('click', () => {
    const name = newSecInput.value.trim();
    if (!name) return;
    mutateShelf((secs) => {
      secs.push({ id: generateId('sec'), name, itemIds: [] });
    });
    newSecInput.value = '';
  });

  btnAdopt.addEventListener('click', () => {
    const { catalog } = getState();
    const sorting = catalog.sortings.find((s) => s.id === adoptSelect.value);
    if (!sorting) return;
    if (!confirm(t('shelf.editor.confirmAdopt', { name: sortingName(sorting) }))) return;
    const newSections = convertSortingToShelfSections(catalog, sorting);
    onUpdateShelf(newSections);
    render();
    notify(t('shelf.editor.adopted', { name: sortingName(sorting) }), 'success');
  });

  function open() {
    render();
    dialog.showModal();
  }

  return { open, render };
}
