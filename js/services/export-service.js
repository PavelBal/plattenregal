import { migrateCatalog } from '../schema.js';
import { t, formatDate, formatLabel } from '../i18n/i18n.js';

function triggerDownload(filename, content, mimeType) {
  const blob = new Blob([content], { type: mimeType });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function todayStamp() {
  return new Date().toISOString().slice(0, 10);
}

export function exportCatalogJson(catalog) {
  const json = JSON.stringify(catalog, null, 2);
  triggerDownload(`plattenregal-catalog-${todayStamp()}.json`, json, 'application/json;charset=utf-8');
}

// The Markdown text of the active view (pure; date: the "Stand" shown).
export function buildMarkdown(catalog, groups, sortingName, date = new Date()) {
  const lines = [
    `# ${t('export.markdown.heading')}`,
    ``,
    `- **${t('export.markdown.date')}:** ${formatDate(date)}`,
    `- **${t('export.markdown.total')}:** ${catalog.items.length}`,
    `- **${t('export.markdown.sorting')}:** ${sortingName}`,
    ``
  ];

  for (const group of groups) {
    if (!group.items.length) continue;
    lines.push(`## ${group.title}`);
    if (group.subtitle && !group.isShelfSection) {
      lines.push(`_${group.subtitle}_`);
    }
    lines.push('');
    lines.push(t('export.markdown.tableHeader'));
    lines.push('|---:|---|---|---|---:|---|---|---|');
    group.items.forEach((item, idx) => {
      const esc = (v) => String(v ?? '').replace(/\|/g, '\\|').replace(/\n/g, ' ');
      lines.push(
        `| ${idx + 1} | ${esc(item.artist)} | ${esc(item.title)} | ${esc(formatLabel(item.format))} | ${item.year || '–'} | ${esc(item.genre)} | ${esc(item.condition || '–')} | ${esc(item.notes)} |`
      );
    });
    lines.push('');
  }

  return lines.join('\n');
}

export function exportActiveViewMarkdown(catalog, groups, sortingName) {
  triggerDownload(`plattenregal-${todayStamp()}.md`, buildMarkdown(catalog, groups, sortingName), 'text/markdown;charset=utf-8');
}

export async function readImportedJsonFile(file) {
  const text = await file.text();
  const parsed = JSON.parse(text);
  return migrateCatalog(parsed);
}
