import { generateId, SORT_FIELDS } from '../schema.js';
import { t, formatLabel, sortFieldLabel, sortingDescription } from '../i18n/i18n.js';
import { suggestSorting } from '../services/gemini-service.js';
import { convertSortingToShelfSections } from '../core/sorting-engine.js';
import { escapeHtml } from './catalog-view.js';

export function setupSortManager({
  getState,
  onSaveSorting,
  onDeleteSorting,
  onSelectSorting,
  onUpdateShelf,
  notify
}) {
  // --- Custom Rule Sortings Modal ---
  const sortModal = document.getElementById('sort-modal');
  const form = document.getElementById('custom-sort-form');
  const heading = document.getElementById('sort-form-heading');
  const editIdInput = document.getElementById('sort-edit-id');
  const nameInput = document.getElementById('sort-name');
  const groupBySelect = document.getElementById('sort-group-by');
  const c1Field = document.getElementById('sort-c1-field');
  const c1Dir = document.getElementById('sort-c1-dir');
  const c2Field = document.getElementById('sort-c2-field');
  const c2Dir = document.getElementById('sort-c2-dir');
  const c3Field = document.getElementById('sort-c3-field');
  const c3Dir = document.getElementById('sort-c3-dir');
  const btnReset = document.getElementById('btn-sort-reset');
  const savedList = document.getElementById('saved-sortings-list');

  function populateFieldSelects() {
    const opts = SORT_FIELDS
      .map((field) => `<option value="${field}">${escapeHtml(sortFieldLabel(field))}</option>`)
      .join('');
    c1Field.innerHTML = opts;
    const none = `<option value="">${escapeHtml(t('sortManager.fieldNone'))}</option>`;
    c2Field.innerHTML = `${none}${opts}`;
    c3Field.innerHTML = `${none}${opts}`;
  }
  populateFieldSelects();

  // The form's heading: new, or editing the sorting with that ID.
  function renderHeading() {
    const editing = editIdInput.value
      ? getState().catalog.sortings.find((s) => s.id === editIdInput.value)
      : null;
    heading.textContent = editing ? t('sortManager.editHeading', { name: editing.name }) : t('sortManager.newHeading');
  }

  renderHeading();

  function resetForm() {
    form.reset();
    editIdInput.value = '';
    renderHeading();
    c1Field.value = 'artist';
    c1Dir.value = 'asc';
    c2Field.value = 'year';
    c2Dir.value = 'asc';
    c3Field.value = '';
    btnReset.hidden = true;
  }

  function renderSavedList() {
    const { catalog } = getState();
    const customs = catalog.sortings.filter((s) => !s.builtin);
    if (!customs.length) {
      savedList.innerHTML = `<p class="hint-text">${escapeHtml(t('sortManager.noneSaved'))}</p>`;
      return;
    }

    savedList.innerHTML = customs
      .map((s) => {
        const typeLabel = escapeHtml(t(s.type === 'ai' ? 'sortManager.typeAi' : 'sortManager.typeRules'));
        const description = sortingDescription(s);
        return `
          <div class="saved-sort-row">
            <div>
              <strong>${escapeHtml(s.name)}</strong>
              <div class="hint-text" style="margin:0;">${typeLabel}${description ? ` · ${escapeHtml(description)}` : ''}</div>
            </div>
            <div style="display:flex;gap:0.35rem;">
              <button type="button" class="btn btn-secondary btn-sm js-activate-sort" data-id="${escapeHtml(s.id)}">${escapeHtml(t('sortManager.activate'))}</button>
              ${s.type === 'rules' ? `<button type="button" class="btn btn-ghost btn-sm js-edit-sort" data-id="${escapeHtml(s.id)}">${escapeHtml(t('sortManager.edit'))}</button>` : ''}
              <button type="button" class="btn btn-danger btn-sm js-del-sort" data-id="${escapeHtml(s.id)}">✕</button>
            </div>
          </div>
        `;
      })
      .join('');

    savedList.querySelectorAll('.js-activate-sort').forEach((btn) => {
      btn.addEventListener('click', () => {
        onSelectSorting(btn.dataset.id);
        sortModal.close();
      });
    });

    savedList.querySelectorAll('.js-edit-sort').forEach((btn) => {
      btn.addEventListener('click', () => {
        const s = catalog.sortings.find((x) => x.id === btn.dataset.id);
        if (!s || s.type !== 'rules') return;
        editIdInput.value = s.id;
        nameInput.value = s.name;
        groupBySelect.value = s.groupBy || 'none';
        c1Field.value = s.criteria[0]?.field || 'artist';
        c1Dir.value = s.criteria[0]?.direction || 'asc';
        c2Field.value = s.criteria[1]?.field || '';
        c2Dir.value = s.criteria[1]?.direction || 'asc';
        c3Field.value = s.criteria[2]?.field || '';
        c3Dir.value = s.criteria[2]?.direction || 'asc';
        renderHeading();
        btnReset.hidden = false;
      });
    });

    savedList.querySelectorAll('.js-del-sort').forEach((btn) => {
      btn.addEventListener('click', () => {
        if (!confirm(t('sortManager.confirmDelete'))) return;
        onDeleteSorting(btn.dataset.id);
        renderSavedList();
      });
    });
  }

  btnReset.addEventListener('click', resetForm);

  form.addEventListener('submit', (e) => {
    e.preventDefault();
    const name = nameInput.value.trim();
    if (!name) return;

    const criteria = [{ field: c1Field.value, direction: c1Dir.value }];
    if (c2Field.value) criteria.push({ field: c2Field.value, direction: c2Dir.value });
    if (c3Field.value) criteria.push({ field: c3Field.value, direction: c3Dir.value });

    // The description is generated from the criteria when shown, in the app language
    // (sortingDescription()); none is stored.
    const sorting = {
      id: editIdInput.value || generateId('sort'),
      name,
      type: 'rules',
      builtin: false,
      groupBy: groupBySelect.value,
      criteria,
      description: ''
    };

    onSaveSorting(sorting, true);
    resetForm();
    renderSavedList();
    notify(t('sortManager.saved', { name: sorting.name }), 'success');
  });

  function openSortManager() {
    resetForm();
    renderSavedList();
    sortModal.showModal();
  }

  // --- AI Sorting Modal ---
  const aiModal = document.getElementById('ai-sort-modal');
  const aiPromptInput = document.getElementById('ai-sort-prompt');
  const btnRunAi = document.getElementById('btn-run-ai-sort');
  const aiStatus = document.getElementById('ai-sort-status');
  const aiPreview = document.getElementById('ai-sort-preview');
  const aiResultName = document.getElementById('ai-result-name');
  const aiResultDesc = document.getElementById('ai-result-desc');
  const aiResultGroups = document.getElementById('ai-result-groups');
  const btnSaveAi = document.getElementById('btn-save-ai-sort');
  const btnApplyAiShelf = document.getElementById('btn-apply-ai-to-shelf');

  let lastAiResult = null;

  document.querySelectorAll('#ai-presets .chip').forEach((chip) => {
    chip.addEventListener('click', () => {
      aiPromptInput.value = chip.dataset.prompt;
    });
  });

  btnRunAi.addEventListener('click', async () => {
    const { catalog, settings } = getState();
    if (!settings.geminiApiKey) {
      notify(t('common.needGeminiKey'), 'error');
      return;
    }
    if (!catalog.items.length) {
      notify(t('ai.error.noItems'), 'error');
      return;
    }

    btnRunAi.disabled = true;
    aiStatus.textContent = t('ai.status.running');
    aiPreview.hidden = true;

    try {
      const suggestion = await suggestSorting({
        apiKey: settings.geminiApiKey,
        model: settings.geminiModel,
        items: catalog.items,
        promptText: aiPromptInput.value
      });

      lastAiResult = suggestion;
      aiResultName.value = suggestion.name;
      aiResultDesc.textContent = suggestion.description;
      renderAiGroups();

      aiPreview.hidden = false;
      aiStatus.textContent = t('ai.status.done', { count: suggestion.groups.length });
    } catch (err) {
      aiStatus.textContent = err.message;
      notify(err.message, 'error');
    } finally {
      btnRunAi.disabled = false;
    }
  });

  // The suggested groups with their items (format labels in the app language).
  function renderAiGroups() {
    const { catalog } = getState();
    const itemMap = new Map(catalog.items.map((i) => [i.id, i]));
    aiResultGroups.innerHTML = lastAiResult.groups
      .map((g) => {
        const list = g.itemIds
          .map((id) => {
            const item = itemMap.get(id);
            return item ? `<li>${escapeHtml(item.artist)} – ${escapeHtml(item.title)} (${escapeHtml(formatLabel(item.format))})</li>` : '';
          })
          .join('');
        return `
          <div class="ai-group-card">
            <h4>${escapeHtml(g.title)} (${g.itemIds.length})</h4>
            ${g.rationale ? `<p class="hint-text" style="margin:0;">${escapeHtml(g.rationale)}</p>` : ''}
            <ul class="ai-group-items">${list}</ul>
          </div>
        `;
      })
      .join('');
  }

  btnSaveAi.addEventListener('click', () => {
    if (!lastAiResult) return;
    const sorting = {
      id: generateId('aisort'),
      name: aiResultName.value.trim() || lastAiResult.name,
      type: 'ai',
      builtin: false,
      description: lastAiResult.description,
      prompt: lastAiResult.prompt,
      createdAt: new Date().toISOString(),
      groups: lastAiResult.groups
    };
    onSaveSorting(sorting, true);
    aiModal.close();
    notify(t('ai.savedToast', { name: sorting.name }), 'success');
  });

  btnApplyAiShelf.addEventListener('click', () => {
    if (!lastAiResult) return;
    const { catalog } = getState();
    if (!confirm(t('ai.confirmApply'))) return;

    const tempSorting = {
      id: 'temp-ai',
      name: aiResultName.value.trim() || lastAiResult.name,
      type: 'ai',
      groups: lastAiResult.groups
    };
    const newSections = convertSortingToShelfSections(catalog, tempSorting);
    onUpdateShelf(newSections);
    onSelectSorting('builtin-shelf');
    aiModal.close();
    notify(t('ai.appliedToast'), 'success');
  });

  function openAiSort() {
    aiStatus.textContent = '';
    aiModal.showModal();
  }

  // After a language switch: the texts this module renders, with the selections and the typed
  // name kept. (The dialogs are modal, so neither is open while Settings switches.)
  function retranslate() {
    const selected = [c1Field.value, c2Field.value, c3Field.value];
    populateFieldSelects();
    [c1Field.value, c2Field.value, c3Field.value] = selected;
    renderHeading();
    renderSavedList();
    // A suggestion still shown from before; its texts are the AI's own and stay.
    if (lastAiResult) renderAiGroups();
    aiStatus.textContent = '';
  }

  return { openSortManager, openAiSort, retranslate };
}
