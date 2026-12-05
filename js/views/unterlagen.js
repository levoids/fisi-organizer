/**
 * Gemeinsame Datei-, Ordner- & Notiz-Bibliothek für:
 * - Unterrichtsunterlagen (`STORES.UNTERLAGEN`, inkl. Google-Drive-Sync & 25-MB-On-Demand)
 * - Anleitungen (`STORES.ANLEITUNGEN`, betriebliche Schritt-für-Schritt-Anleitungen, Ordner & Dateien)
 */

import {
  STORES,
  getActiveRecords,
  saveRecord,
  softDeleteMany,
  softDeleteRecord
} from '../db.js';
import { formatDateTimeDE, pluralizeDE } from '../date-utils.js';
import {
  classifyFile,
  downloadBlobFile,
  formatFileSizeDE,
  isLargeDriveFile,
  openFilePreviewModal
} from '../media-utils.js';
import {
  downloadDriveFileBlob,
  releaseLargeFileOfflineCopy,
  saveLargeFileOffline
} from '../google-drive.js';
import { copyTextToClipboard } from '../pdf-export.js';
import { ICONS, escapeHtml, preserveScrollDuring, showConfirmDialog, showInputDialog, showToast } from '../ui.js';

const LIBRARY_CONFIGS = Object.freeze({
  [STORES.UNTERLAGEN]: {
    storeName: STORES.UNTERLAGEN,
    routeBase: 'unterlagen',
    title: 'Unterrichtsunterlagen',
    rootLabel: 'Unterrichtsunterlagen',
    eyebrow: 'Dateien & Notizen',
    emptyTitle: 'Noch keine Unterlagen abgelegt',
    emptyDesc:
      'Erstelle Ordner für Lernfelder oder Fächer, lade beliebige Dateien hoch oder lege schlichte Textnotizen an.',
    searchPlaceholder: 'Ordner, Dateinamen und Notizinhalte live durchsuchen…',
    folderPlaceholder: 'z. B. Lernfeld 5 – Netzwerke',
    noteTitlePlaceholder: 'z. B. Mitschrift Subnetting / VLANs',
    noteBodyPlaceholder: 'Reinen Text oder Stichpunkte eintragen…',
    noteSubtitle: 'Schlichte Textnotiz im aktuellen Ordner',
    newNoteBtnLabel: 'Neue Notiz',
    driveEnabled: true
  },
  [STORES.ANLEITUNGEN]: {
    storeName: STORES.ANLEITUNGEN,
    routeBase: 'anleitungen',
    title: 'Anleitungen',
    rootLabel: 'Anleitungen',
    eyebrow: 'Betriebliche Abläufe & How-Tos',
    emptyTitle: 'Noch keine Anleitungen abgelegt',
    emptyDesc:
      'Lege Ordner für Themen an, schreibe Schritt-für-Schritt-Anleitungen als Notiz (z. B. Handy-Austausch & Einrichtung) oder lade PDFs, Screenshots und Dateien hoch.',
    searchPlaceholder: 'Ordner, Anleitungen und Dateien live durchsuchen…',
    folderPlaceholder: 'z. B. Handy-Tausch, Onboarding, Drucker',
    noteTitlePlaceholder: 'z. B. Handy austauschen & neu einrichten',
    noteBodyPlaceholder: 'Schritt-für-Schritt-Anleitung oder Stichpunkte eintragen…',
    noteSubtitle: 'Schlichte Anleitung im aktuellen Ordner',
    newNoteBtnLabel: 'Neue Anleitung',
    driveEnabled: true
  }
});

const searchStateByStore = {
  [STORES.UNTERLAGEN]: { query: '', typeFilter: 'all', pendingOpenItemId: null },
  [STORES.ANLEITUNGEN]: { query: '', typeFilter: 'all', pendingOpenItemId: null }
};

function getSearchState(storeName) {
  if (!searchStateByStore[storeName]) {
    searchStateByStore[storeName] = { query: '', typeFilter: 'all', pendingOpenItemId: null };
  }
  return searchStateByStore[storeName];
}

const SEARCH_TYPE_OPTIONS = Object.freeze([
  { id: 'all', label: 'Alles' },
  { id: 'folder', label: 'Ordner' },
  { id: 'note', label: 'Notizen' },
  { id: 'file', label: 'Alle Dateien' },
  { id: 'pdf', label: 'PDF-Dokumente' },
  { id: 'image', label: 'Bilder' },
  { id: 'text', label: 'Textdateien' },
  { id: 'other', label: 'Sonstige (Word, PPT, ZIP…)' }
]);

function matchesSearchTypeFilter(item, filterId) {
  if (!filterId || filterId === 'all') return true;
  if (filterId === 'folder') return item.kind === 'folder';
  if (filterId === 'note') return item.kind === 'note';
  if (filterId === 'file') return item.kind === 'file';
  if (item.kind !== 'file') return false;
  const info = classifyFile(item.fileName || item.title, item.mimeType);
  return info.previewType === filterId;
}

function getFilterOptionLabel(filterId) {
  return SEARCH_TYPE_OPTIONS.find((opt) => opt.id === filterId)?.label || 'Alles';
}

function normalizeItem(record) {
  return {
    ...record,
    kind: record.kind || 'file',
    parentId: record.parentId || null,
    title: record.title || record.fileName || 'Unbenannt'
  };
}

function buildFolderMap(items) {
  const map = new Map();
  for (const item of items) {
    if (item.kind === 'folder') {
      map.set(item.id, item);
    }
  }
  return map;
}

function getBreadcrumbs(folderId, folderMap) {
  const chain = [];
  const visited = new Set();
  let cursor = folderId;

  while (cursor && folderMap.has(cursor) && !visited.has(cursor)) {
    visited.add(cursor);
    const folder = folderMap.get(cursor);
    chain.unshift(folder);
    cursor = folder.parentId || null;
  }

  return chain;
}

function getFolderPathLabel(parentId, folderMap, rootLabel) {
  if (!parentId || !folderMap.has(parentId)) {
    return rootLabel;
  }
  const crumbs = getBreadcrumbs(parentId, folderMap);
  return [rootLabel, ...crumbs.map((c) => c.title)].join(' / ');
}

function collectDescendantIds(folderId, allItems) {
  const ids = [folderId];
  const queue = [folderId];
  const seen = new Set(ids);

  while (queue.length > 0) {
    const parent = queue.shift();
    for (const item of allItems) {
      if (item.parentId === parent && !seen.has(item.id)) {
        seen.add(item.id);
        ids.push(item.id);
        if (item.kind === 'folder') {
          queue.push(item.id);
        }
      }
    }
  }
  return ids;
}

function countDirectChildren(folderId, allItems) {
  let folders = 0;
  let files = 0;
  let notes = 0;
  for (const item of allItems) {
    if (item.parentId !== folderId) continue;
    if (item.kind === 'folder') folders += 1;
    else if (item.kind === 'note') notes += 1;
    else files += 1;
  }
  return { folders, files, notes, total: folders + files + notes };
}

function buildMatchSnippet(text, query) {
  const clean = String(text || '').replace(/\s+/g, ' ').trim();
  if (!clean) return '';
  if (!query) {
    return clean.length > 110 ? `${clean.slice(0, 107)}…` : clean;
  }
  const idx = clean.toLowerCase().indexOf(query.toLowerCase());
  if (idx < 0) {
    return clean.length > 110 ? `${clean.slice(0, 107)}…` : clean;
  }
  const start = Math.max(0, idx - 38);
  const end = Math.min(clean.length, idx + query.length + 68);
  return `${start > 0 ? '…' : ''}${clean.slice(start, end)}${end < clean.length ? '…' : ''}`;
}

const CHECKLIST_LINE_RE = /^(\s*(?:-\s*)?)\[([ xX])\](\s+.*)$/;

function hasInteractiveBlocks(text) {
  const src = String(text || '');
  return src.includes('```') || src.split(/\r?\n/).some((l) => CHECKLIST_LINE_RE.test(l));
}

function renderInteractiveNoteHtml(content) {
  const lines = String(content || '').split(/\r?\n/);
  const blocks = [];
  const codeSnippets = [];
  let checkedCount = 0;
  let totalChecks = 0;

  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    const fenceMatch = /^\s*```([^\s`]*)\s*$/.exec(line);
    if (fenceMatch) {
      const lang = fenceMatch[1] || 'Code';
      const codeLines = [];
      i += 1;
      while (i < lines.length && !/^\s*```\s*$/.test(lines[i])) {
        codeLines.push(lines[i]);
        i += 1;
      }
      if (i < lines.length) i += 1; // closing ```
      const codeText = codeLines.join('\n');
      const codeIdx = codeSnippets.length;
      codeSnippets.push(codeText);
      blocks.push(`
        <div class="note-code-block">
          <div class="note-code-block__head">
            <span class="note-code-block__lang">${escapeHtml(lang)}</span>
            <button type="button" class="btn btn--ghost btn--sm" data-copy-code="${codeIdx}">
              ${ICONS.copy}
              <span>Kopieren</span>
            </button>
          </div>
          <pre class="note-code-block__pre"><code>${escapeHtml(codeText)}</code></pre>
        </div>
      `);
      continue;
    }

    const checkMatch = CHECKLIST_LINE_RE.exec(line);
    if (checkMatch) {
      const isChecked = checkMatch[2].toLowerCase() === 'x';
      const label = checkMatch[3].trim();
      totalChecks += 1;
      if (isChecked) checkedCount += 1;
      blocks.push(`
        <label class="note-checklist-item ${isChecked ? 'is-checked' : ''}">
          <input type="checkbox" data-toggle-check-line="${i}" ${isChecked ? 'checked' : ''}>
          <span>${escapeHtml(label)}</span>
        </label>
      `);
      i += 1;
      continue;
    }

    if (!line.trim()) {
      blocks.push('<div class="note-view__spacer"></div>');
    } else {
      blocks.push(`<p class="note-view__line">${escapeHtml(line)}</p>`);
    }
    i += 1;
  }

  return {
    html: blocks.join('') || '<p class="note-view__empty">Noch kein Inhalt eingetragen.</p>',
    codeSnippets,
    checkedCount,
    totalChecks
  };
}

/**
 * Öffnet das Modal zum Lesen/Abhaken oder Bearbeiten einer Textnotiz / Anleitung.
 */
function openNoteEditorModal({ storeName, cfg, note = null, parentId, onSaved, onDeleted }) {
  const root = document.getElementById('modal-root');
  if (!root) return;

  let currentRecord = note ? { ...note } : null;
  let draftTitle = currentRecord?.title || '';
  let draftContent = currentRecord?.content || '';
  const isEdit = Boolean(currentRecord);
  const previouslyFocused = document.activeElement;
  const isGuide = storeName === STORES.ANLEITUNGEN;
  let mode = isEdit && hasInteractiveBlocks(draftContent) ? 'view' : 'edit';
  let currentCodeSnippets = [];
  let changedWhileOpen = false;

  const backdrop = document.createElement('div');
  backdrop.className = 'modal-backdrop';

  const renderModal = () => {
    const noun = isGuide ? 'Anleitung' : 'Notiz';
    const rendered = mode === 'view' ? renderInteractiveNoteHtml(draftContent) : null;
    currentCodeSnippets = rendered ? rendered.codeSnippets : [];

    backdrop.innerHTML = `
      <form class="modal-dialog modal-dialog--note" role="dialog" aria-modal="true" aria-labelledby="note-modal-title">
        <div class="preview-modal__header">
          <div>
            <h2 id="note-modal-title" class="modal-dialog__title">
              ${
                mode === 'view'
                  ? escapeHtml(draftTitle || noun)
                  : isEdit
                    ? `${noun} bearbeiten`
                    : `Neue ${noun} anlegen`
              }
            </h2>
            ${
              currentRecord?.updatedAt
                ? `<p class="preview-modal__subtitle">Zuletzt geändert am ${escapeHtml(formatDateTimeDE(currentRecord.updatedAt))}</p>`
                : `<p class="preview-modal__subtitle">${escapeHtml(cfg.noteSubtitle)}</p>`
            }
          </div>
          <div class="preview-modal__actions">
            ${
              isEdit
                ? `
                  <button type="button" class="btn btn--secondary btn--sm" data-note-toggle-mode>
                    <span>${mode === 'view' ? 'Bearbeiten' : 'Ansicht'}</span>
                  </button>
                  <button type="button" class="btn btn--secondary btn--sm" data-note-copy>
                    ${ICONS.copy}
                    <span>Kopieren</span>
                  </button>
                `
                : ''
            }
            <button type="button" class="btn btn--ghost btn--sm" data-note-close>Schließen</button>
          </div>
        </div>

        ${
          mode === 'view'
            ? `
              ${
                rendered.totalChecks > 0
                  ? `
                    <div class="note-checklist-bar">
                      <span class="note-checklist-bar__progress">
                        Checkliste: ${rendered.checkedCount} / ${rendered.totalChecks} erledigt
                      </span>
                      ${
                        rendered.checkedCount > 0
                          ? `<button type="button" class="btn btn--ghost btn--sm" data-reset-checklist>Checkliste zurücksetzen</button>`
                          : ''
                      }
                    </div>
                  `
                  : ''
              }
              <div class="note-view-body">
                ${rendered.html}
              </div>
              <div class="modal-dialog__actions modal-dialog__actions--split">
                <div>
                  <button type="button" class="btn btn--danger btn--sm" data-note-delete>
                    ${ICONS.papierkorb}
                    <span>In Papierkorb</span>
                  </button>
                </div>
                <div class="modal-dialog__actions-right">
                  <button type="button" class="btn btn--secondary" data-note-toggle-mode>Bearbeiten</button>
                  <button type="button" class="btn btn--primary" data-note-close>Fertig</button>
                </div>
              </div>
            `
            : `
              <div class="note-modal__fields">
                <div class="form-field">
                  <label class="form-label" for="note-title-input">Titel</label>
                  <input
                    type="text"
                    id="note-title-input"
                    class="form-control"
                    required
                    autocomplete="off"
                    placeholder="${escapeHtml(cfg.noteTitlePlaceholder)}"
                    value="${escapeHtml(draftTitle)}"
                  >
                </div>
                <div class="form-field">
                  <div class="note-editor-toolbar">
                    <label class="form-label" for="note-content-input">${isGuide ? 'Beschreibung / Schritte' : 'Notiztext'}</label>
                    <div class="note-editor-toolbar__actions">
                      <button type="button" class="btn btn--ghost btn--sm" data-insert-check>+ Checkpunkt</button>
                      <button type="button" class="btn btn--ghost btn--sm" data-insert-code>+ Code-Block</button>
                    </div>
                  </div>
                  <textarea
                    id="note-content-input"
                    class="form-control note-modal__textarea"
                    rows="12"
                    placeholder="${escapeHtml(cfg.noteBodyPlaceholder)}"
                  >${escapeHtml(draftContent)}</textarea>
                </div>
              </div>

              <div class="modal-dialog__actions modal-dialog__actions--split">
                <div>
                  ${
                    isEdit
                      ? `<button type="button" class="btn btn--danger btn--sm" data-note-delete>${ICONS.papierkorb}<span>In Papierkorb</span></button>`
                      : ''
                  }
                </div>
                <div class="modal-dialog__actions-right">
                  <button type="button" class="btn btn--secondary" data-note-close>Abbrechen</button>
                  <button type="submit" class="btn btn--primary">Speichern</button>
                </div>
              </div>
            `
        }
      </form>
    `;

    const form = backdrop.querySelector('form');
    const titleInput = backdrop.querySelector('#note-title-input');
    const contentInput = backdrop.querySelector('#note-content-input');

    if (titleInput) {
      titleInput.addEventListener('input', () => {
        draftTitle = titleInput.value;
      });
    }
    if (contentInput) {
      contentInput.addEventListener('input', () => {
        draftContent = contentInput.value;
      });
    }

    if (form && mode === 'edit') {
      form.addEventListener('submit', async (event) => {
        event.preventDefault();
        const title = (titleInput ? titleInput.value : draftTitle).trim();
        const content = contentInput ? contentInput.value : draftContent;
        if (!title) {
          if (titleInput) titleInput.focus({ preventScroll: true });
          return;
        }

        try {
          await saveRecord(storeName, {
            ...(currentRecord || {}),
            kind: 'note',
            parentId: currentRecord ? currentRecord.parentId : parentId,
            title,
            content
          });
          changedWhileOpen = false;
          close();
          showToast(isEdit ? `${noun} aktualisiert.` : `${noun} gespeichert.`, { tone: 'success' });
          await onSaved();
        } catch (err) {
          console.error(`[${cfg.title}] Speichern fehlgeschlagen:`, err);
          showToast('Eintrag konnte nicht gespeichert werden.', { tone: 'danger' });
        }
      });
    }
  };

  const persistChecklistMutation = async (nextContent) => {
    draftContent = nextContent;
    if (!currentRecord) {
      renderModal();
      return;
    }
    try {
      currentRecord = await saveRecord(storeName, {
        ...currentRecord,
        kind: 'note',
        title: draftTitle || currentRecord.title,
        content: draftContent
      });
      changedWhileOpen = true;
      renderModal();
    } catch (err) {
      console.error(`[${cfg.title}] Checkliste speichern fehlgeschlagen:`, err);
      showToast('Checkliste konnte nicht gespeichert werden.', { tone: 'danger' });
    }
  };

  renderModal();
  root.innerHTML = '';
  root.appendChild(backdrop);

  requestAnimationFrame(() => {
    backdrop.classList.add('is-visible');
    const titleInput = backdrop.querySelector('#note-title-input');
    if (titleInput) titleInput.focus({ preventScroll: true });
  });

  const close = () => {
    document.removeEventListener('keydown', onKeyDown);
    backdrop.classList.remove('is-visible');
    const shouldRefresh = changedWhileOpen;
    window.setTimeout(() => {
      if (backdrop.parentNode === root) {
        root.innerHTML = '';
      }
      if (previouslyFocused && typeof previouslyFocused.focus === 'function') {
        previouslyFocused.focus({ preventScroll: true });
      }
      if (shouldRefresh && onSaved) {
        onSaved();
      }
    }, 160);
  };

  const onKeyDown = (event) => {
    if (event.key === 'Escape') {
      event.preventDefault();
      close();
    }
  };

  document.addEventListener('keydown', onKeyDown);

  backdrop.addEventListener('change', async (event) => {
    const checkInput = event.target.closest('[data-toggle-check-line]');
    if (!checkInput) return;
    const lineIdx = Number(checkInput.dataset.toggleCheckLine);
    const lines = String(draftContent || '').split(/\r?\n/);
    if (!Number.isInteger(lineIdx) || !lines[lineIdx]) return;
    lines[lineIdx] = lines[lineIdx].replace(
      CHECKLIST_LINE_RE,
      (_, prefix, _mark, rest) => `${prefix}[${checkInput.checked ? 'x' : ' '}]${rest}`
    );
    await persistChecklistMutation(lines.join('\n'));
  });

  backdrop.addEventListener('click', async (event) => {
    if (event.target === backdrop || event.target.closest('[data-note-close]')) {
      close();
      return;
    }

    if (event.target.closest('[data-note-toggle-mode]')) {
      mode = mode === 'view' ? 'edit' : 'view';
      renderModal();
      return;
    }

    const insertCheckBtn = event.target.closest('[data-insert-check]');
    if (insertCheckBtn) {
      const textarea = backdrop.querySelector('#note-content-input');
      if (textarea) {
        const prefix = textarea.value && !textarea.value.endsWith('\n') ? '\n' : '';
        textarea.value = `${textarea.value}${prefix}[ ] `;
        draftContent = textarea.value;
        textarea.focus();
        textarea.selectionStart = textarea.selectionEnd = textarea.value.length;
      }
      return;
    }

    const insertCodeBtn = event.target.closest('[data-insert-code]');
    if (insertCodeBtn) {
      const textarea = backdrop.querySelector('#note-content-input');
      if (textarea) {
        const prefix = textarea.value && !textarea.value.endsWith('\n') ? '\n' : '';
        const snippet = `${prefix}\`\`\`powershell\n\n\`\`\`\n`;
        const cursorPos = textarea.value.length + prefix.length + 14;
        textarea.value = `${textarea.value}${snippet}`;
        draftContent = textarea.value;
        textarea.focus();
        textarea.selectionStart = textarea.selectionEnd = cursorPos;
      }
      return;
    }

    if (event.target.closest('[data-reset-checklist]')) {
      const lines = String(draftContent || '').split(/\r?\n/);
      const resetLines = lines.map((line) =>
        line.replace(CHECKLIST_LINE_RE, (_, prefix, _mark, rest) => `${prefix}[ ]${rest}`)
      );
      await persistChecklistMutation(resetLines.join('\n'));
      showToast('Checkliste zurückgesetzt.', { tone: 'info' });
      return;
    }

    const copyCodeBtn = event.target.closest('[data-copy-code]');
    if (copyCodeBtn) {
      const idx = Number(copyCodeBtn.dataset.copyCode);
      const codeText = currentCodeSnippets[idx] ?? '';
      try {
        await copyTextToClipboard(codeText);
        showToast('Code in die Zwischenablage kopiert.', { tone: 'success', duration: 1800 });
      } catch {
        showToast('Kopieren fehlgeschlagen.', { tone: 'danger' });
      }
      return;
    }

    if (event.target.closest('[data-note-copy]')) {
      const combined = `${draftTitle.trim()}\n\n${draftContent}`.trim();
      if (!combined) {
        showToast(isGuide ? 'Anleitung ist leer.' : 'Notiz ist leer.', { tone: 'warning' });
        return;
      }
      try {
        await copyTextToClipboard(combined);
        showToast(
          isGuide ? 'Anleitung in die Zwischenablage kopiert.' : 'Notiz in die Zwischenablage kopiert.',
          { tone: 'success' }
        );
      } catch {
        showToast('Kopieren fehlgeschlagen.', { tone: 'danger' });
      }
      return;
    }

    if (event.target.closest('[data-note-delete]') && currentRecord) {
      const targetRec = currentRecord;
      changedWhileOpen = false;
      close();
      window.setTimeout(async () => {
        const noun = isGuide ? 'Anleitung' : 'Notiz';
        const confirmed = await showConfirmDialog({
          title: `${noun} „${targetRec.title}“ löschen?`,
          message:
            'Der Eintrag wird in den Papierkorb verschoben und kann dort innerhalb von 14 Tagen wiederhergestellt werden.',
          confirmText: 'In den Papierkorb',
          cancelText: 'Abbrechen',
          destructive: true
        });
        if (!confirmed) return;
        await softDeleteRecord(storeName, targetRec.id);
        showToast(`${noun} in den Papierkorb verschoben.`, { tone: 'info' });
        if (onDeleted) await onDeleted();
      }, 175);
    }
  });
}

/**
 * Öffnet ein schlichtes Modal, um eine Datei, Notiz/Anleitung oder einen Ordner in einen anderen Ordner zu verschieben.
 */
function openMoveItemModal({ storeName, item, allItems, folderMap, rootLabel, onMoved }) {
  const root = document.getElementById('modal-root');
  if (!root || !item) return;

  const previouslyFocused = document.activeElement;
  const excludedIds = new Set();
  if (item.kind === 'folder') {
    excludedIds.add(item.id);
    for (const desc of collectDescendants(item.id, allItems)) {
      if (desc.kind === 'folder') excludedIds.add(desc.id);
    }
  }

  const candidateFolders = allItems
    .filter((i) => i.kind === 'folder' && !excludedIds.has(i.id))
    .map((folder) => {
      const pathParts = getBreadcrumbs(folder.id, folderMap)
        .filter((c) => c.id !== null)
        .map((c) => c.label);
      return {
        id: folder.id,
        pathLabel: pathParts.join(' / ') || folder.title
      };
    })
    .sort((a, b) => a.pathLabel.localeCompare(b.pathLabel, 'de'));

  const options = [
    { id: null, pathLabel: `${rootLabel} (Hauptebene)` },
    ...candidateFolders
  ];

  const itemLabel = item.fileName || item.title || 'Element';
  const currentParent = item.parentId ?? null;

  const backdrop = document.createElement('div');
  backdrop.className = 'modal-backdrop';
  backdrop.innerHTML = `
    <div class="modal-dialog modal-dialog--move" role="dialog" aria-modal="true" aria-labelledby="move-modal-title">
      <div class="preview-modal__header">
        <div>
          <h2 id="move-modal-title" class="modal-dialog__title">In Ordner verschieben</h2>
          <p class="preview-modal__subtitle">${escapeHtml(itemLabel)}</p>
        </div>
        <button type="button" class="btn btn--ghost btn--sm" data-move-close>Schließen</button>
      </div>

      <div class="move-folder-list" role="listbox" aria-label="Zielordner wählen">
        ${options
          .map((opt) => {
            const isCurrent = opt.id === currentParent;
            return `
              <button
                type="button"
                class="move-folder-item ${isCurrent ? 'is-current' : ''}"
                data-move-dest="${opt.id === null ? '' : escapeHtml(opt.id)}"
                ${isCurrent ? 'disabled' : ''}
              >
                <span class="move-folder-item__icon">${ICONS.folder}</span>
                <span class="move-folder-item__label">${escapeHtml(opt.pathLabel)}</span>
                ${isCurrent ? '<span class="move-folder-item__tag">Aktuell</span>' : ''}
              </button>
            `;
          })
          .join('')}
      </div>
    </div>
  `;

  root.innerHTML = '';
  root.appendChild(backdrop);

  const close = () => {
    document.removeEventListener('keydown', onKeyDown);
    backdrop.classList.remove('is-visible');
    window.setTimeout(() => {
      if (backdrop.parentNode === root) root.innerHTML = '';
      if (previouslyFocused && typeof previouslyFocused.focus === 'function') {
        previouslyFocused.focus({ preventScroll: true });
      }
    }, 150);
  };

  const onKeyDown = (ev) => {
    if (ev.key === 'Escape') {
      ev.preventDefault();
      close();
    }
  };
  document.addEventListener('keydown', onKeyDown);

  backdrop.addEventListener('click', async (ev) => {
    if (ev.target === backdrop || ev.target.closest('[data-move-close]')) {
      close();
      return;
    }
    const destBtn = ev.target.closest('[data-move-dest]');
    if (destBtn && !destBtn.disabled) {
      const destId = destBtn.dataset.moveDest || null;
      destBtn.disabled = true;
      try {
        await saveRecord(storeName, { ...item, parentId: destId });
        const destName = options.find((o) => o.id === destId)?.pathLabel || rootLabel;
        close();
        showToast(`„${itemLabel}“ nach „${destName}“ verschoben.`, { tone: 'success' });
        if (onMoved) await onMoved();
      } catch (err) {
        console.error('[Bibliothek] Verschieben fehlgeschlagen:', err);
        showToast('Verschieben fehlgeschlagen.', { tone: 'danger' });
        destBtn.disabled = false;
      }
    }
  });

  requestAnimationFrame(() => backdrop.classList.add('is-visible'));
}

/**
 * Gemeinsamer Renderer für Unterrichtsunterlagen und Anleitungen.
 */
async function renderLibraryView(container, context, cfg) {
  const { storeName, routeBase, rootLabel, driveEnabled } = cfg;
  const searchState = getSearchState(storeName);

  const rawItems = await getActiveRecords(storeName);
  const allItems = rawItems.map(normalizeItem);
  const folderMap = buildFolderMap(allItems);

  const requestedFolderId = context.subId || null;
  const currentFolderId = requestedFolderId && folderMap.has(requestedFolderId) ? requestedFolderId : null;
  const breadcrumbs = getBreadcrumbs(currentFolderId, folderMap);

  const isOrphanedToRoot = (item) =>
    item.parentId !== null && !folderMap.has(item.parentId);

  const currentItems = allItems.filter((item) => {
    if (currentFolderId === null) {
      return item.parentId === null || isOrphanedToRoot(item);
    }
    return item.parentId === currentFolderId;
  });

  const folders = currentItems
    .filter((i) => i.kind === 'folder')
    .sort((a, b) => a.title.localeCompare(b.title, 'de', { sensitivity: 'base' }));

  const files = currentItems
    .filter((i) => i.kind === 'file')
    .sort((a, b) => a.title.localeCompare(b.title, 'de', { sensitivity: 'base' }));

  const notes = currentItems
    .filter((i) => i.kind === 'note')
    .sort((a, b) => a.title.localeCompare(b.title, 'de', { sensitivity: 'base' }));

  const totalFiles = allItems.filter((i) => i.kind === 'file').length;
  const totalNotes = allItems.filter((i) => i.kind === 'note').length;
  const totalFolders = folderMap.size;

  const currentFolderObj = currentFolderId ? folderMap.get(currentFolderId) : null;
  const isSearchModeActive = () => Boolean(searchState.query.trim() || searchState.typeFilter !== 'all');

  const renderSearchResults = (query, typeFilter = searchState.typeFilter) => {
    const q = query.trim().toLowerCase();
    if (!q && typeFilter === 'all') return '';

    const matches = allItems
      .filter((item) => {
        if (!matchesSearchTypeFilter(item, typeFilter)) return false;
        if (!q) return true;
        if (item.title.toLowerCase().includes(q)) return true;
        if (item.fileName && item.fileName.toLowerCase().includes(q)) return true;
        if (item.kind === 'note' && String(item.content || '').toLowerCase().includes(q)) return true;
        return false;
      })
      .sort((a, b) => {
        const rank = { folder: 0, note: 1, file: 2 };
        return (rank[a.kind] ?? 3) - (rank[b.kind] ?? 3) || a.title.localeCompare(b.title, 'de');
      });

    const filterLabel = getFilterOptionLabel(typeFilter);
    const captionSuffix = [
      q ? `für „${query.trim()}“` : '',
      typeFilter !== 'all' ? `Filter: ${filterLabel}` : ''
    ]
      .filter(Boolean)
      .join(' · ');

    if (matches.length === 0) {
      return `
        <section class="empty-state">
          <span class="empty-state__icon">${ICONS.search}</span>
          <h2 class="empty-state__title">Keine Treffer ${captionSuffix ? `(${escapeHtml(captionSuffix)})` : ''}</h2>
          <p class="empty-state__desc">
            Passe den Suchbegriff oder den Dateityp-Filter rechts in der Suchleiste an.
          </p>
        </section>
      `;
    }

    return `
      <section class="search-results" aria-label="Suchergebnisse">
        <p class="section-caption">
          ${escapeHtml(pluralizeDE(matches.length, 'Treffer', 'Treffer'))}${captionSuffix ? ` · ${escapeHtml(captionSuffix)}` : ''}
        </p>
        <div class="doc-list" role="list">
          ${matches
            .map((item) => {
              const pathLabel = getFolderPathLabel(item.parentId, folderMap, rootLabel);
              if (item.kind === 'folder') {
                return `
                  <button type="button" class="doc-row doc-row--interactive" role="listitem" data-search-jump="${escapeHtml(item.id)}">
                    <span class="doc-row__icon doc-row__icon--folder">${ICONS.unterlagen}</span>
                    <div class="doc-row__body">
                      <div class="doc-row__title-line">
                        <span class="doc-row__title">${escapeHtml(item.title)}</span>
                        <span class="type-pill">Ordner</span>
                      </div>
                      <p class="doc-row__meta">${escapeHtml(pathLabel)}</p>
                    </div>
                    <span class="doc-row__jump-hint">Öffnen ${ICONS.arrowRight}</span>
                  </button>
                `;
              }

              if (item.kind === 'note') {
                const snippet = buildMatchSnippet(item.content, query.trim());
                return `
                  <button type="button" class="doc-row doc-row--interactive" role="listitem" data-search-jump="${escapeHtml(item.id)}">
                    <span class="doc-row__icon doc-row__icon--note">${ICONS.note}</span>
                    <div class="doc-row__body">
                      <div class="doc-row__title-line">
                        <span class="doc-row__title">${escapeHtml(item.title)}</span>
                        <span class="type-pill">${storeName === STORES.ANLEITUNGEN ? 'Anleitung' : 'Notiz'}</span>
                      </div>
                      <p class="doc-row__meta">${escapeHtml(pathLabel)}</p>
                      ${snippet ? `<p class="doc-row__snippet">${escapeHtml(snippet)}</p>` : ''}
                    </div>
                    <span class="doc-row__jump-hint">Öffnen ${ICONS.arrowRight}</span>
                  </button>
                `;
              }

              const fileInfo = classifyFile(item.fileName || item.title, item.mimeType);
              const sizeLabel = formatFileSizeDE(item.fileSize ?? item.blob?.size ?? 0);
              return `
                <button type="button" class="doc-row doc-row--interactive" role="listitem" data-search-jump="${escapeHtml(item.id)}">
                  <span class="doc-row__icon">${ICONS[fileInfo.iconKey] || ICONS.fileGeneric}</span>
                  <div class="doc-row__body">
                    <div class="doc-row__title-line">
                      <span class="doc-row__title">${escapeHtml(item.fileName || item.title)}</span>
                      <span class="type-pill">${escapeHtml(fileInfo.badge)}</span>
                      <span class="size-pill">${escapeHtml(sizeLabel)}</span>
                    </div>
                    <p class="doc-row__meta">${escapeHtml(pathLabel)}</p>
                  </div>
                  <span class="doc-row__jump-hint">Zum Treffer ${ICONS.arrowRight}</span>
                </button>
              `;
            })
            .join('')}
        </div>
      </section>
    `;
  };

  const renderFolderContents = () => {
    if (folders.length === 0 && files.length === 0 && notes.length === 0) {
      return `
        <section class="empty-state">
          <span class="empty-state__icon">${storeName === STORES.ANLEITUNGEN ? ICONS.guide : ICONS.unterlagen}</span>
          <h2 class="empty-state__title">
            ${currentFolderObj ? `Ordner „${escapeHtml(currentFolderObj.title)}“ ist leer` : escapeHtml(cfg.emptyTitle)}
          </h2>
          <p class="empty-state__desc">${escapeHtml(cfg.emptyDesc)}</p>
        </section>
      `;
    }

    const foldersSection =
      folders.length > 0
        ? `
          <section class="doc-section" aria-label="Ordner">
            <h2 class="section-caption">Ordner (${folders.length})</h2>
            <div class="folder-grid" role="list">
              ${folders
                .map((folder) => {
                  const counts = countDirectChildren(folder.id, allItems);
                  const summaryParts = [];
                  if (counts.folders > 0) summaryParts.push(pluralizeDE(counts.folders, 'Ordner', 'Ordner'));
                  if (counts.files > 0) summaryParts.push(pluralizeDE(counts.files, 'Datei', 'Dateien'));
                  if (counts.notes > 0) {
                    summaryParts.push(
                      storeName === STORES.ANLEITUNGEN
                        ? pluralizeDE(counts.notes, 'Anleitung', 'Anleitungen')
                        : pluralizeDE(counts.notes, 'Notiz', 'Notizen')
                    );
                  }
                  const metaText = summaryParts.length > 0 ? summaryParts.join(' · ') : 'Leer';

                  return `
                    <article class="folder-card" role="listitem">
                      <button
                        type="button"
                        class="folder-card__open"
                        data-open-folder="${escapeHtml(folder.id)}"
                      >
                        <span class="doc-row__icon doc-row__icon--folder">${ICONS.unterlagen}</span>
                        <div class="folder-card__text">
                          <span class="folder-card__title">${escapeHtml(folder.title)}</span>
                          <span class="folder-card__meta">${escapeHtml(metaText)}</span>
                        </div>
                      </button>
                      <div class="folder-card__actions">
                        <button
                          type="button"
                          class="btn btn--ghost btn--sm btn--icon-only"
                          data-move-item="${escapeHtml(folder.id)}"
                          aria-label="Ordner ${escapeHtml(folder.title)} verschieben"
                          title="In anderen Ordner verschieben"
                        >
                          ${ICONS.folder}
                        </button>
                        <button
                          type="button"
                          class="btn btn--ghost btn--sm btn--icon-only"
                          data-rename-folder="${escapeHtml(folder.id)}"
                          aria-label="Ordner ${escapeHtml(folder.title)} umbenennen"
                          title="Umbenennen"
                        >
                          ${ICONS.edit}
                        </button>
                        <button
                          type="button"
                          class="btn btn--ghost btn--sm btn--icon-danger"
                          data-delete-folder="${escapeHtml(folder.id)}"
                          aria-label="Ordner ${escapeHtml(folder.title)} löschen"
                          title="In den Papierkorb verschieben"
                        >
                          ${ICONS.papierkorb}
                        </button>
                      </div>
                    </article>
                  `;
                })
                .join('')}
            </div>
          </section>
        `
        : '';

    const filesSection =
      files.length > 0
        ? `
          <section class="doc-section" aria-label="Dateien">
            <h2 class="section-caption">Dateien (${files.length})</h2>
            <div class="doc-list" role="list">
              ${files
                .map((file) => {
                  const fileName = file.fileName || file.title;
                  const info = classifyFile(fileName, file.mimeType);
                  const sizeBytes = file.fileSize ?? file.blob?.size ?? 0;
                  const sizeLabel = formatFileSizeDE(sizeBytes);
                  const isLarge =
                    driveEnabled && (file.storageMode === 'on-demand-drive' || isLargeDriveFile(sizeBytes));
                  const hasLocalBlob = file.blob instanceof Blob;
                  const hasDriveCopy = driveEnabled && Boolean(file.driveFileId);
                  const canPreview = info.previewType !== 'other';

                  const storageBadgeHtml = !driveEnabled
                    ? '<span class="local-pill">Lokal</span>'
                    : !isLarge
                      ? hasLocalBlob
                        ? '<span class="local-pill">Lokal</span>'
                        : '<span class="drive-pill">Aus Drive laden</span>'
                      : hasLocalBlob
                        ? '<span class="local-pill">&gt; 25 MB · Offline gespeichert</span>'
                        : '<span class="drive-pill" title="Datei über 25 MB – wird erst beim Öffnen aus Google Drive geladen">&gt; 25 MB · On-Demand (Drive)</span>';

                  return `
                    <article class="doc-row" role="listitem" data-item-id="${escapeHtml(file.id)}">
                      <div class="doc-row__main" ${canPreview ? `data-preview-file="${escapeHtml(file.id)}" tabindex="0" role="button"` : ''}>
                        <span class="doc-row__icon">${ICONS[info.iconKey] || ICONS.fileGeneric}</span>
                        <div class="doc-row__body">
                          <div class="doc-row__title-line">
                            <span class="doc-row__title">${escapeHtml(fileName)}</span>
                            <span class="type-pill">${escapeHtml(info.badge)}</span>
                            <span class="size-pill">${escapeHtml(sizeLabel)}</span>
                            ${storageBadgeHtml}
                          </div>
                          <p class="doc-row__meta">
                            ${escapeHtml(info.kindLabel)} · Hochgeladen am ${escapeHtml(formatDateTimeDE(file.createdAt))}
                          </p>
                        </div>
                      </div>
                      <div class="doc-row__actions">
                        ${
                          isLarge && !hasLocalBlob && hasDriveCopy
                            ? `
                              <button type="button" class="btn btn--primary btn--sm" data-save-offline="${escapeHtml(file.id)}">
                                ${ICONS.cloud}
                                <span>Offline speichern</span>
                              </button>
                            `
                            : ''
                        }
                        ${
                          isLarge && hasLocalBlob && hasDriveCopy
                            ? `
                              <button
                                type="button"
                                class="btn btn--ghost btn--sm"
                                data-release-offline="${escapeHtml(file.id)}"
                                title="Lokale Kopie entfernen und wieder On-Demand aus Google Drive laden"
                              >
                                Nur On-Demand
                              </button>
                            `
                            : ''
                        }
                        ${
                          canPreview
                            ? `
                              <button type="button" class="btn btn--secondary btn--sm" data-preview-file="${escapeHtml(file.id)}">
                                ${ICONS.eye}
                                <span>${hasLocalBlob || !driveEnabled ? 'Vorschau' : 'Aus Drive öffnen'}</span>
                              </button>
                            `
                            : `
                              <button type="button" class="btn btn--secondary btn--sm" data-download-file="${escapeHtml(file.id)}">
                                ${ICONS.download}
                                <span>Öffnen / Laden</span>
                              </button>
                            `
                        }
                        ${
                          canPreview
                            ? `
                              <button
                                type="button"
                                class="btn btn--ghost btn--sm btn--icon-only"
                                data-download-file="${escapeHtml(file.id)}"
                                aria-label="${escapeHtml(fileName)} herunterladen"
                                title="Herunterladen"
                              >
                                ${ICONS.download}
                              </button>
                            `
                            : ''
                        }
                        <button
                          type="button"
                          class="btn btn--ghost btn--sm btn--icon-only"
                          data-move-item="${escapeHtml(file.id)}"
                          aria-label="${escapeHtml(fileName)} verschieben"
                          title="In anderen Ordner verschieben"
                        >
                          ${ICONS.folder}
                        </button>
                        <button
                          type="button"
                          class="btn btn--ghost btn--sm btn--icon-danger"
                          data-delete-item="${escapeHtml(file.id)}"
                          aria-label="${escapeHtml(fileName)} löschen"
                          title="In den Papierkorb verschieben"
                        >
                          ${ICONS.papierkorb}
                        </button>
                      </div>
                    </article>
                  `;
                })
                .join('')}
            </div>
          </section>
        `
        : '';

    const notesSectionTitle = storeName === STORES.ANLEITUNGEN ? 'Anleitungen' : 'Notizen';
    const notesSection =
      notes.length > 0
        ? `
          <section class="doc-section" aria-label="${notesSectionTitle}">
            <h2 class="section-caption">${notesSectionTitle} (${notes.length})</h2>
            <div class="notes-grid" role="list">
              ${notes
                .map((note) => {
                  const preview = String(note.content || '').trim();
                  const snippet = preview.length > 150 ? `${preview.slice(0, 147)}…` : preview;
                  return `
                    <article class="note-card" role="listitem" data-item-id="${escapeHtml(note.id)}">
                      <button type="button" class="note-card__main" data-open-note="${escapeHtml(note.id)}">
                        <div class="note-card__top">
                          <span class="doc-row__icon doc-row__icon--note">${ICONS.note}</span>
                          <span class="note-card__date">${escapeHtml(formatDateTimeDE(note.updatedAt))}</span>
                        </div>
                        <h3 class="note-card__title">${escapeHtml(note.title)}</h3>
                        <p class="note-card__excerpt">
                          ${snippet ? escapeHtml(snippet) : 'Noch kein Text eingetragen.'}
                        </p>
                      </button>
                      <div class="note-card__footer">
                        <button type="button" class="btn btn--secondary btn--sm" data-open-note="${escapeHtml(note.id)}">
                          Bearbeiten
                        </button>
                        <div class="note-card__footer-right">
                          <button
                            type="button"
                            class="btn btn--ghost btn--sm btn--icon-only"
                            data-move-item="${escapeHtml(note.id)}"
                            aria-label="${escapeHtml(note.title)} verschieben"
                            title="In anderen Ordner verschieben"
                          >
                            ${ICONS.folder}
                          </button>
                          <button
                            type="button"
                            class="btn btn--ghost btn--sm btn--icon-danger"
                            data-delete-item="${escapeHtml(note.id)}"
                            aria-label="${escapeHtml(note.title)} löschen"
                            title="In den Papierkorb verschieben"
                          >
                            ${ICONS.papierkorb}
                          </button>
                        </div>
                      </div>
                    </article>
                  `;
                })
                .join('')}
            </div>
          </section>
        `
        : '';

    return `${foldersSection}${notesSection}${filesSection}`;
  };

  const notesCountLabel =
    storeName === STORES.ANLEITUNGEN
      ? pluralizeDE(totalNotes, 'Anleitung', 'Anleitungen')
      : pluralizeDE(totalNotes, 'Notiz', 'Notizen');

  container.innerHTML = `
    <section class="view-header">
      <div>
        <p class="view-header__eyebrow">${escapeHtml(cfg.eyebrow)}</p>
        <h1 class="view-header__title">${escapeHtml(cfg.title)}</h1>
        <p class="view-header__subtitle">
          ${escapeHtml(pluralizeDE(totalFiles, 'Datei', 'Dateien'))} ·
          ${escapeHtml(notesCountLabel)} ·
          ${escapeHtml(pluralizeDE(totalFolders, 'Ordner', 'Ordner'))}
        </p>
      </div>
      <div class="view-header__actions">
        <button type="button" class="btn btn--secondary btn--sm" data-action-new-folder>
          ${ICONS.folderPlus}
          <span>Neuer Ordner</span>
        </button>
        <button type="button" class="btn btn--secondary btn--sm" data-action-new-note>
          ${ICONS.note}
          <span>${escapeHtml(cfg.newNoteBtnLabel)}</span>
        </button>
        <button type="button" class="btn btn--primary btn--sm" data-action-upload>
          ${ICONS.upload}
          <span>Dateien hochladen</span>
        </button>
        <input type="file" id="input-unterlagen-upload" class="sr-only-input" multiple aria-label="Dateien hochladen">
      </div>
    </section>

    <div class="search-bar-wrap" id="unterlagen-search-wrap">
      <div class="search-bar__field">
        <span class="search-bar__icon">${ICONS.search}</span>
        <input
          type="search"
          id="input-unterlagen-search"
          class="form-control search-bar__input search-bar__input--with-filter"
          placeholder="${escapeHtml(cfg.searchPlaceholder)}"
          value="${escapeHtml(searchState.query)}"
          aria-label="${escapeHtml(cfg.title)} durchsuchen"
        >
        <button
          type="button"
          id="btn-doc-search-filter"
          class="search-bar__filter-btn ${searchState.typeFilter !== 'all' ? 'has-filter' : ''}"
          aria-label="Nach Dateityp oder Bereich filtern"
          aria-haspopup="menu"
          aria-expanded="false"
          title="Art der Datei / des Eintrags filtern"
          ${isSearchModeActive() ? '' : 'hidden'}
        >
          ${ICONS.filter}
          ${searchState.typeFilter !== 'all' ? '<span class="search-bar__filter-dot" aria-hidden="true"></span>' : ''}
        </button>

        <div class="search-filter-menu" id="doc-search-filter-menu" role="menu" hidden>
          <div class="search-filter-menu__title">Suchen nach Art</div>
          ${SEARCH_TYPE_OPTIONS.map(
            (opt) => `
              <button
                type="button"
                class="search-filter-menu__item ${searchState.typeFilter === opt.id ? 'is-selected' : ''}"
                role="menuitemradio"
                aria-checked="${searchState.typeFilter === opt.id ? 'true' : 'false'}"
                data-search-filter-option="${opt.id}"
              >
                <span>${escapeHtml(opt.label)}</span>
                <span class="search-filter-menu__check" aria-hidden="true">${searchState.typeFilter === opt.id ? '✓' : ''}</span>
              </button>
            `
          ).join('')}
        </div>
      </div>

      <button
        type="button"
        class="btn btn--ghost btn--sm search-bar__clear"
        id="btn-clear-doc-search"
        ${isSearchModeActive() ? '' : 'hidden'}
      >
        Zurücksetzen
      </button>
    </div>

    <nav class="breadcrumbs" aria-label="Ordnerpfad">
      <button
        type="button"
        class="breadcrumbs__item ${currentFolderId === null ? 'is-current' : ''}"
        data-breadcrumb-folder=""
      >
        ${escapeHtml(rootLabel)}
      </button>
      ${breadcrumbs
        .map(
          (crumb, idx) => `
          <span class="breadcrumbs__sep" aria-hidden="true">/</span>
          <button
            type="button"
            class="breadcrumbs__item ${idx === breadcrumbs.length - 1 ? 'is-current' : ''}"
            data-breadcrumb-folder="${escapeHtml(crumb.id)}"
          >
            ${escapeHtml(crumb.title)}
          </button>
        `
        )
        .join('')}
    </nav>

    <div id="unterlagen-content-host">
      ${isSearchModeActive() ? renderSearchResults(searchState.query, searchState.typeFilter) : renderFolderContents()}
    </div>
  `;

  const reloadCurrent = () =>
    preserveScrollDuring(container, () => renderLibraryView(container, context, cfg));

  const searchWrap = container.querySelector('#unterlagen-search-wrap');
  const searchInput = container.querySelector('#input-unterlagen-search');
  const filterBtn = container.querySelector('#btn-doc-search-filter');
  const filterMenu = container.querySelector('#doc-search-filter-menu');
  const contentHost = container.querySelector('#unterlagen-content-host');
  const clearBtn = container.querySelector('#btn-clear-doc-search');
  let searchFocused = false;
  let filterMenuOpen = false;

  const bindCreationActions = (scope) => {
    scope.querySelectorAll('[data-action-new-folder]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const name = await showInputDialog({
          title: 'Neuer Ordner',
          label: 'Ordnername',
          placeholder: cfg.folderPlaceholder,
          confirmText: 'Ordner anlegen'
        });
        if (!name) return;
        await saveRecord(storeName, {
          kind: 'folder',
          parentId: currentFolderId,
          title: name
        });
        showToast(`Ordner „${name}“ angelegt.`, { tone: 'success' });
        await reloadCurrent();
      });
    });

    scope.querySelectorAll('[data-action-new-note]').forEach((btn) => {
      btn.addEventListener('click', () => {
        openNoteEditorModal({
          storeName,
          cfg,
          note: null,
          parentId: currentFolderId,
          onSaved: reloadCurrent
        });
      });
    });

    const uploadInput = container.querySelector('#input-unterlagen-upload');
    scope.querySelectorAll('[data-action-upload]').forEach((btn) => {
      btn.addEventListener('click', () => {
        if (!uploadInput) return;
        uploadInput.value = '';
        uploadInput.click();
      });
    });
  };

  const bindContentInteractions = () => {
    contentHost.querySelectorAll('[data-search-jump]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const targetId = btn.dataset.searchJump;
        const targetItem = allItems.find((i) => i.id === targetId);
        if (!targetItem) return;

        searchState.query = '';
        searchState.typeFilter = 'all';
        if (targetItem.kind === 'folder') {
          context.navigate(`${routeBase}/${targetItem.id}`);
          return;
        }

        const destFolder =
          targetItem.parentId && folderMap.has(targetItem.parentId) ? targetItem.parentId : null;
        searchState.pendingOpenItemId = targetItem.id;
        const targetRoute = destFolder ? `${routeBase}/${destFolder}` : routeBase;
        const currentRouteStr = currentFolderId ? `${routeBase}/${currentFolderId}` : routeBase;

        if (targetRoute === currentRouteStr) {
          reloadCurrent();
        } else {
          context.navigate(targetRoute);
        }
      });
    });

    contentHost.querySelectorAll('[data-open-folder]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const id = btn.dataset.openFolder;
        if (id) context.navigate(`${routeBase}/${id}`);
      });
    });

    contentHost.querySelectorAll('[data-rename-folder]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const folder = folderMap.get(btn.dataset.renameFolder);
        if (!folder) return;
        const newName = await showInputDialog({
          title: 'Ordner umbenennen',
          label: 'Neuer Ordnername',
          initialValue: folder.title,
          placeholder: cfg.folderPlaceholder,
          confirmText: 'Umbenennen'
        });
        if (!newName || newName === folder.title) return;
        await saveRecord(storeName, { ...folder, title: newName });
        showToast(`Ordner in „${newName}“ umbenannt.`, { tone: 'success' });
        await reloadCurrent();
      });
    });

    contentHost.querySelectorAll('[data-delete-folder]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const folder = folderMap.get(btn.dataset.deleteFolder);
        if (!folder) return;

        const idsToDelete = collectDescendantIds(folder.id, allItems);
        const childCount = idsToDelete.length - 1;
        const msg =
          childCount > 0
            ? `Der Ordner „${folder.title}“ sowie ${pluralizeDE(childCount, 'enthaltenes Element', 'enthaltene Elemente')} werden in den 14-Tage-Papierkorb verschoben.`
            : `Der Ordner „${folder.title}“ wird in den 14-Tage-Papierkorb verschoben.`;

        const confirmed = await showConfirmDialog({
          title: 'Ordner löschen?',
          message: msg,
          confirmText: 'In den Papierkorb',
          cancelText: 'Abbrechen',
          destructive: true
        });
        if (!confirmed) return;

        await softDeleteMany(storeName, idsToDelete);
        showToast(`Ordner „${folder.title}“ in den Papierkorb verschoben.`, { tone: 'info' });
        await reloadCurrent();
      });
    });

    contentHost.querySelectorAll('[data-preview-file]').forEach((el) => {
      const openPreview = async () => {
        const item = allItems.find((i) => i.id === el.dataset.previewFile);
        if (!item) return;

        if (item.blob instanceof Blob) {
          openFilePreviewModal(item);
          return;
        }

        if (driveEnabled && item.driveFileId) {
          showToast(`Lade „${item.fileName || item.title}“ aus Google Drive…`, { tone: 'info' });
          try {
            const fetchedBlob = await downloadDriveFileBlob(
              item.driveFileId,
              item.mimeType || 'application/octet-stream'
            );
            openFilePreviewModal({ ...item, blob: fetchedBlob });
          } catch (err) {
            showToast(err?.message || 'Datei konnte nicht aus Google Drive geladen werden.', {
              tone: 'danger',
              duration: 5000
            });
          }
          return;
        }

        showToast('Für diese Datei liegt kein lokaler Inhalt vor.', { tone: 'warning' });
      };
      el.addEventListener('click', openPreview);
      if (el.tagName !== 'BUTTON') {
        el.addEventListener('keydown', (e) => {
          if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault();
            openPreview();
          }
        });
      }
    });

    contentHost.querySelectorAll('[data-download-file]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const item = allItems.find((i) => i.id === btn.dataset.downloadFile);
        if (!item) return;

        if (item.blob instanceof Blob) {
          downloadBlobFile(item.blob, item.fileName || item.title);
          return;
        }

        if (driveEnabled && item.driveFileId) {
          btn.disabled = true;
          showToast(`Lade „${item.fileName || item.title}“ aus Google Drive…`, { tone: 'info' });
          try {
            const fetchedBlob = await downloadDriveFileBlob(
              item.driveFileId,
              item.mimeType || 'application/octet-stream'
            );
            downloadBlobFile(fetchedBlob, item.fileName || item.title);
          } catch (err) {
            showToast(err?.message || 'Download aus Google Drive fehlgeschlagen.', {
              tone: 'danger',
              duration: 5000
            });
          } finally {
            btn.disabled = false;
          }
          return;
        }

        showToast('Keine lokale Dateiversion vorhanden.', { tone: 'warning' });
      });
    });

    if (driveEnabled) {
      contentHost.querySelectorAll('[data-save-offline]').forEach((btn) => {
        btn.addEventListener('click', async () => {
          const id = btn.dataset.saveOffline;
          if (!id) return;
          btn.disabled = true;
          const originalHtml = btn.innerHTML;
          btn.innerHTML = `${ICONS.cloud}<span>Lade…</span>`;
          try {
            await saveLargeFileOffline(id, storeName);
            showToast('Datei wurde dauerhaft offline gespeichert.', { tone: 'success' });
            await reloadCurrent();
          } catch (err) {
            showToast(err?.message || 'Offline-Speicherung fehlgeschlagen.', {
              tone: 'danger',
              duration: 5000
            });
            btn.disabled = false;
            btn.innerHTML = originalHtml;
          }
        });
      });

      contentHost.querySelectorAll('[data-release-offline]').forEach((btn) => {
        btn.addEventListener('click', async () => {
          const id = btn.dataset.releaseOffline;
          if (!id) return;
          try {
            await releaseLargeFileOfflineCopy(id, storeName);
            showToast('Lokale Offline-Kopie entfernt – Datei bleibt On-Demand in Google Drive.', {
              tone: 'info'
            });
            await reloadCurrent();
          } catch (err) {
            showToast(err?.message || 'Konnte lokale Kopie nicht entfernen.', { tone: 'danger' });
          }
        });
      });
    }

    contentHost.querySelectorAll('[data-open-note]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const note = allItems.find((i) => i.id === btn.dataset.openNote);
        if (!note) return;
        openNoteEditorModal({
          storeName,
          cfg,
          note,
          parentId: currentFolderId,
          onSaved: reloadCurrent,
          onDeleted: reloadCurrent
        });
      });
    });

    contentHost.querySelectorAll('[data-move-item]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const item = allItems.find((i) => i.id === btn.dataset.moveItem);
        if (!item) return;
        openMoveItemModal({
          storeName,
          item,
          allItems,
          folderMap,
          rootLabel,
          onMoved: reloadCurrent
        });
      });
    });

    contentHost.querySelectorAll('[data-delete-item]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const item = allItems.find((i) => i.id === btn.dataset.deleteItem);
        if (!item) return;

        const label =
          item.kind === 'note'
            ? storeName === STORES.ANLEITUNGEN
              ? 'Anleitung'
              : 'Notiz'
            : 'Datei';
        const confirmed = await showConfirmDialog({
          title: `${label} löschen?`,
          message: `„${item.fileName || item.title}“ wird in den Papierkorb verschoben und kann dort innerhalb von 14 Tagen wiederhergestellt werden.`,
          confirmText: 'In den Papierkorb',
          cancelText: 'Abbrechen',
          destructive: true
        });
        if (!confirmed) return;

        await softDeleteRecord(storeName, item.id);
        showToast(`${label} in den Papierkorb verschoben.`, { tone: 'info' });
        await reloadCurrent();
      });
    });

    bindCreationActions(contentHost);
  };

  const headerEl = container.querySelector('.view-header');
  if (headerEl) bindCreationActions(headerEl);

  const uploadFilesToCurrentFolder = async (fileList) => {
    const selectedFiles = Array.from(fileList || []);
    if (selectedFiles.length === 0) return;

    let uploadedCount = 0;
    let largeCount = 0;

    for (const file of selectedFiles) {
      const large = driveEnabled && isLargeDriveFile(file.size);
      if (large) largeCount += 1;

      try {
        await saveRecord(storeName, {
          kind: 'file',
          parentId: currentFolderId,
          title: file.name,
          fileName: file.name,
          mimeType: file.type || '',
          fileSize: file.size,
          storageMode: large ? 'on-demand-drive' : 'local',
          blob: file
        });
        uploadedCount += 1;
      } catch (err) {
        console.error(`[${cfg.title}] Upload fehlgeschlagen:`, file.name, err);
        showToast(`Fehler beim Speichern von „${file.name}“.`, { tone: 'danger' });
      }
    }

    if (uploadedCount > 0) {
      const msg =
        largeCount > 0
          ? `${pluralizeDE(uploadedCount, 'Datei', 'Dateien')} gespeichert (${largeCount}× > 25 MB für Drive On-Demand markiert).`
          : `${pluralizeDE(uploadedCount, 'Datei', 'Dateien')} gespeichert.`;
      showToast(msg, { tone: 'success' });
      await reloadCurrent();
    }
  };

  const uploadInput = container.querySelector('#input-unterlagen-upload');
  if (uploadInput) {
    uploadInput.addEventListener('change', async () => {
      await uploadFilesToCurrentFolder(uploadInput.files);
    });
  }

  // Drag & Drop zum Hochladen direkt in den aktuellen Ordner
  const dropOverlay = document.createElement('div');
  dropOverlay.className = 'drop-upload-overlay';
  dropOverlay.hidden = true;
  dropOverlay.innerHTML = `
    <div class="drop-upload-overlay__box">
      <span class="drop-upload-overlay__icon">${ICONS.upload}</span>
      <p class="drop-upload-overlay__title">Dateien hier ablegen</p>
      <p class="drop-upload-overlay__sub">Werden direkt in „${escapeHtml(
        currentFolderId ? folderMap.get(currentFolderId)?.title || rootLabel : rootLabel
      )}“ hochgeladen</p>
    </div>
  `;
  container.appendChild(dropOverlay);

  let dragDepth = 0;
  const hasDraggedFiles = (ev) =>
    Boolean(ev.dataTransfer && Array.from(ev.dataTransfer.types || []).includes('Files'));

  const onDragEnter = (ev) => {
    if (!hasDraggedFiles(ev)) return;
    ev.preventDefault();
    dragDepth += 1;
    dropOverlay.hidden = false;
  };
  const onDragOver = (ev) => {
    if (!hasDraggedFiles(ev)) return;
    ev.preventDefault();
    if (ev.dataTransfer) ev.dataTransfer.dropEffect = 'copy';
  };
  const onDragLeave = (ev) => {
    if (!hasDraggedFiles(ev)) return;
    dragDepth = Math.max(0, dragDepth - 1);
    if (dragDepth === 0) dropOverlay.hidden = true;
  };
  const onDrop = async (ev) => {
    if (!hasDraggedFiles(ev)) return;
    ev.preventDefault();
    dragDepth = 0;
    dropOverlay.hidden = true;
    if (ev.dataTransfer?.files?.length) {
      await uploadFilesToCurrentFolder(ev.dataTransfer.files);
    }
  };

  container.addEventListener('dragenter', onDragEnter);
  container.addEventListener('dragover', onDragOver);
  container.addEventListener('dragleave', onDragLeave);
  container.addEventListener('drop', onDrop);

  container.querySelectorAll('[data-breadcrumb-folder]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const targetFolder = btn.dataset.breadcrumbFolder;
      searchState.query = '';
      searchState.typeFilter = 'all';
      context.navigate(targetFolder ? `${routeBase}/${targetFolder}` : routeBase);
    });
  });

  const syncSearchFilterControls = () => {
    const active = isSearchModeActive();
    const shouldShowFilterBtn = searchFocused || filterMenuOpen || active;

    if (filterBtn) {
      filterBtn.hidden = !shouldShowFilterBtn;
      filterBtn.classList.toggle('has-filter', searchState.typeFilter !== 'all');
      filterBtn.setAttribute('aria-expanded', filterMenuOpen ? 'true' : 'false');
      filterBtn.innerHTML = `${ICONS.filter}${
        searchState.typeFilter !== 'all' ? '<span class="search-bar__filter-dot" aria-hidden="true"></span>' : ''
      }`;
    }

    if (filterMenu) {
      filterMenu.hidden = !filterMenuOpen;
      filterMenu.querySelectorAll('[data-search-filter-option]').forEach((optBtn) => {
        const isSel = optBtn.dataset.searchFilterOption === searchState.typeFilter;
        optBtn.classList.toggle('is-selected', isSel);
        optBtn.setAttribute('aria-checked', isSel ? 'true' : 'false');
        const checkEl = optBtn.querySelector('.search-filter-menu__check');
        if (checkEl) checkEl.textContent = isSel ? '✓' : '';
      });
    }

    if (clearBtn) {
      clearBtn.hidden = !active;
    }
  };

  const refreshSearchHost = () => {
    if (!contentHost) return;
    contentHost.innerHTML = isSearchModeActive()
      ? renderSearchResults(searchState.query, searchState.typeFilter)
      : renderFolderContents();
    bindContentInteractions();
    syncSearchFilterControls();
  };

  if (searchInput) {
    searchInput.addEventListener('focus', () => {
      searchFocused = true;
      syncSearchFilterControls();
    });

    searchInput.addEventListener('input', () => {
      searchState.query = searchInput.value;
      refreshSearchHost();
    });
  }

  if (searchWrap) {
    searchWrap.addEventListener('focusout', (event) => {
      const nextTarget = event.relatedTarget;
      if (nextTarget && searchWrap.contains(nextTarget)) {
        return;
      }
      searchFocused = false;
      filterMenuOpen = false;
      syncSearchFilterControls();
    });
  }

  if (filterBtn && filterMenu) {
    filterBtn.addEventListener('mousedown', (event) => {
      event.preventDefault();
    });

    filterBtn.addEventListener('click', (event) => {
      event.stopPropagation();
      filterMenuOpen = !filterMenuOpen;
      syncSearchFilterControls();
    });

    filterMenu.addEventListener('mousedown', (event) => {
      event.preventDefault();
    });

    filterMenu.querySelectorAll('[data-search-filter-option]').forEach((optBtn) => {
      optBtn.addEventListener('click', () => {
        searchState.typeFilter = optBtn.dataset.searchFilterOption || 'all';
        filterMenuOpen = false;
        refreshSearchHost();
        if (searchInput) searchInput.focus();
      });
    });
  }

  const handleOutsideClick = (event) => {
    if (!searchWrap || searchWrap.contains(event.target)) return;
    if (filterMenuOpen || searchFocused) {
      searchFocused = false;
      filterMenuOpen = false;
      syncSearchFilterControls();
    }
  };

  const handleFilterEscape = (event) => {
    if (event.key === 'Escape' && filterMenuOpen) {
      filterMenuOpen = false;
      syncSearchFilterControls();
    }
  };

  document.addEventListener('click', handleOutsideClick);
  document.addEventListener('keydown', handleFilterEscape);

  if (context.registerCleanup) {
    context.registerCleanup(() => {
      document.removeEventListener('click', handleOutsideClick);
      document.removeEventListener('keydown', handleFilterEscape);
      container.removeEventListener('dragenter', onDragEnter);
      container.removeEventListener('dragover', onDragOver);
      container.removeEventListener('dragleave', onDragLeave);
      container.removeEventListener('drop', onDrop);
    });
  }

  if (clearBtn) {
    clearBtn.addEventListener('click', () => {
      searchState.query = '';
      searchState.typeFilter = 'all';
      filterMenuOpen = false;
      if (searchInput) searchInput.value = '';
      refreshSearchHost();
    });
  }

  syncSearchFilterControls();
  bindContentInteractions();

  if (searchState.pendingOpenItemId) {
    const jumpId = searchState.pendingOpenItemId;
    searchState.pendingOpenItemId = null;
    const item = allItems.find((i) => i.id === jumpId);
    if (item) {
      const rowEl = container.querySelector(`[data-item-id="${CSS.escape(item.id)}"]`);
      if (rowEl) {
        rowEl.scrollIntoView({ behavior: 'smooth', block: 'center' });
        rowEl.classList.add('is-highlighted');
        window.setTimeout(() => rowEl.classList.remove('is-highlighted'), 2200);
      }
      if (item.kind === 'note') {
        openNoteEditorModal({
          storeName,
          cfg,
          note: item,
          parentId: currentFolderId,
          onSaved: reloadCurrent,
          onDeleted: reloadCurrent
        });
      } else if (item.kind === 'file') {
        const info = classifyFile(item.fileName || item.title, item.mimeType);
        if (info.previewType !== 'other') {
          openFilePreviewModal(item);
        }
      }
    }
  }
}

/**
 * Rendert den Bereich „Unterrichtsunterlagen & Notizen“.
 */
export async function renderUnterlagenView(container, context) {
  return renderLibraryView(container, context, LIBRARY_CONFIGS[STORES.UNTERLAGEN]);
}

/**
 * Rendert den Bereich „Anleitungen“ (gleiche Ordner-, Notiz-, Datei- & Suchfunktionen wie Unterlagen).
 */
export async function renderAnleitungenView(container, context) {
  return renderLibraryView(container, context, LIBRARY_CONFIGS[STORES.ANLEITUNGEN]);
}
