/**
 * Excel-Übersicht (Phase 4):
 * Zwei klar getrennte Tabs:
 * 1. Geteilte Team-Tabellen (Links): Titel, direkte URL, kurze Notiz; Klick öffnet in neuem Tab; Bearbeiten & Papierkorb
 * 2. Eigene Tabellen (direkt in der App): Anlegen, Umbenennen, Löschen (Papierkorb),
 *    interaktive Dark-Grey-Tabellenansicht mit Zeilen/Spalten +/- und Live-Formeln
 *    (=SUMME, =SUM, =MITTELWERT, =AVERAGE, + - * / mit Zellbezügen) sowie .xlsx/.csv Import & Export via SheetJS.
 */

import {
  STORES,
  getActiveRecords,
  getRecord,
  saveRecord,
  softDeleteRecord
} from '../db.js';
import { formatDateTimeDE, formatTimeDE, pluralizeDE } from '../date-utils.js';
import {
  evaluateSheet,
  exportSheetToCSV,
  exportSheetToXLSX,
  formatCellCoord,
  importSpreadsheetFile,
  indexToCol,
  isFormulaValue
} from '../spreadsheet-engine.js';
import { ICONS, escapeHtml, showConfirmDialog, showInputDialog, showToast } from '../ui.js';

let activeTab = 'links'; // 'links' | 'sheets'
let excelSearchQuery = '';

const DEFAULT_ROWS = 8;
const DEFAULT_COLS = 5;

function createEmptyGrid(rowCount = DEFAULT_ROWS, colCount = DEFAULT_COLS) {
  return Array.from({ length: rowCount }, () => Array(colCount).fill(''));
}

function normalizeSheetGrid(rawRows) {
  if (!Array.isArray(rawRows) || rawRows.length === 0) {
    return createEmptyGrid();
  }
  const colCount = Math.max(
    1,
    rawRows.reduce((max, r) => Math.max(max, Array.isArray(r) ? r.length : 0), 0)
  );
  return rawRows.map((row) =>
    Array.from({ length: colCount }, (_, c) => String((Array.isArray(row) ? row[c] : '') ?? ''))
  );
}

/**
 * Validiert und normalisiert eine externe URL sicher (erlaubt nur http/https).
 * @param {string} rawUrl
 * @returns {string | null}
 */
function normalizeSafeUrl(rawUrl) {
  const trimmed = String(rawUrl || '').trim();
  if (!trimmed) return null;
  const candidate = /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(trimmed) ? trimmed : `https://${trimmed}`;
  try {
    const parsed = new URL(candidate);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return null;
    }
    return parsed.href;
  } catch {
    return null;
  }
}

/**
 * Erkennt bekannte Cloud-/Team-Plattformen anhand der URL für ein dezentes Label.
 * @param {string} urlStr
 * @returns {{ provider: string, host: string }}
 */
function detectLinkProvider(urlStr) {
  try {
    const host = new URL(urlStr).hostname.toLowerCase().replace(/^www\./, '');
    if (host.includes('sharepoint')) return { provider: 'SharePoint', host };
    if (host.includes('teams.microsoft') || host.includes('teams.live')) return { provider: 'Teams', host };
    if (host.includes('onedrive') || host.includes('1drv.ms')) return { provider: 'OneDrive', host };
    if (host.includes('docs.google.com') || host.includes('sheets.google')) return { provider: 'Google Sheets', host };
    if (host.includes('office.com') || host.includes('excel.cloud')) return { provider: 'Microsoft 365', host };
    return { provider: host || 'Web-Link', host };
  } catch {
    return { provider: 'Web-Link', host: urlStr };
  }
}

/**
 * Öffnet ein Modal zum Anlegen oder Bearbeiten eines Team-Tabellen-Links.
 * @param {{ link?: object | null, onSaved: () => Promise<void> }} config
 */
function openLinkFormModal({ link = null, onSaved }) {
  const root = document.getElementById('modal-root');
  if (!root) return;

  const isEdit = Boolean(link);
  const previouslyFocused = document.activeElement;

  const backdrop = document.createElement('div');
  backdrop.className = 'modal-backdrop';
  backdrop.innerHTML = `
    <form class="modal-dialog modal-dialog--term" role="dialog" aria-modal="true" aria-labelledby="link-modal-title">
      <div class="preview-modal__header">
        <div>
          <h2 id="link-modal-title" class="modal-dialog__title">
            ${isEdit ? 'Team-Link bearbeiten' : 'Neuen Team-Tabellen-Link anlegen'}
          </h2>
          <p class="preview-modal__subtitle">
            Direkter Zugriff auf geteilte Live-Tabellen (z. B. SharePoint, Teams, OneDrive, Google Sheets).
          </p>
        </div>
        <button type="button" class="btn btn--ghost btn--sm" data-link-close>Schließen</button>
      </div>

      <div class="term-modal__fields">
        <div class="form-field">
          <label class="form-label" for="link-input-title">Titel</label>
          <input
            type="text"
            id="link-input-title"
            class="form-control"
            required
            autocomplete="off"
            placeholder="z. B. Schichtplan IT-Support"
            value="${escapeHtml(link?.title || '')}"
          >
        </div>

        <div class="form-field">
          <label class="form-label" for="link-input-url">Direkte URL</label>
          <input
            type="url"
            id="link-input-url"
            class="form-control"
            required
            autocomplete="off"
            placeholder="https://firma.sharepoint.com/..."
            value="${escapeHtml(link?.url || '')}"
          >
        </div>

        <div class="form-field">
          <label class="form-label" for="link-input-note">Kurze Notiz (optional)</label>
          <textarea
            id="link-input-note"
            class="form-control"
            rows="3"
            placeholder="z. B. Jeden Freitag bis 14 Uhr eintragen"
          >${escapeHtml(link?.note || '')}</textarea>
        </div>
      </div>

      <div class="modal-dialog__actions">
        <button type="button" class="btn btn--secondary" data-link-close>Abbrechen</button>
        <button type="submit" class="btn btn--primary">
          ${isEdit ? 'Änderungen speichern' : 'Link speichern'}
        </button>
      </div>
    </form>
  `;

  root.innerHTML = '';
  root.appendChild(backdrop);

  const form = backdrop.querySelector('form');
  const titleInput = backdrop.querySelector('#link-input-title');
  const urlInput = backdrop.querySelector('#link-input-url');
  const noteInput = backdrop.querySelector('#link-input-note');

  requestAnimationFrame(() => {
    backdrop.classList.add('is-visible');
    if (titleInput) titleInput.focus();
  });

  const close = () => {
    document.removeEventListener('keydown', onKeyDown);
    backdrop.classList.remove('is-visible');
    window.setTimeout(() => {
      if (backdrop.parentNode === root) {
        root.innerHTML = '';
      }
      if (previouslyFocused && typeof previouslyFocused.focus === 'function') {
        previouslyFocused.focus();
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

  backdrop.addEventListener('click', (event) => {
    if (event.target === backdrop || event.target.closest('[data-link-close]')) {
      close();
    }
  });

  if (form) {
    form.addEventListener('submit', async (event) => {
      event.preventDefault();
      const title = titleInput.value.trim();
      const safeUrl = normalizeSafeUrl(urlInput.value);
      const note = noteInput.value.trim();

      if (!title) {
        titleInput.focus();
        return;
      }
      if (!safeUrl) {
        showToast('Bitte eine gültige http://- oder https://-URL eingeben.', { tone: 'warning' });
        urlInput.focus();
        return;
      }

      try {
        await saveRecord(STORES.EXCEL, {
          ...(link || {}),
          kind: 'link',
          title,
          url: safeUrl,
          note
        });
        close();
        showToast(isEdit ? `Link „${title}“ aktualisiert.` : `Link „${title}“ gespeichert.`, {
          tone: 'success'
        });
        await onSaved();
      } catch (err) {
        console.error('[Excel] Link speichern fehlgeschlagen:', err);
        showToast('Link konnte nicht gespeichert werden.', { tone: 'danger' });
      }
    });
  }
}

/**
 * Haupteinstiegspunkt der Excel-Übersicht (Übersicht mit 2 Tabs ODER interaktiver Tabellen-Editor).
 * @param {HTMLElement} container
 * @param {{ navigate: (route: string) => void, subId?: string | null, registerCleanup?: (fn: () => Promise<void> | void) => void }} context
 */
export async function renderExcelView(container, context) {
  if (context.subId) {
    activeTab = 'sheets';
    await renderSheetEditorView(container, context.subId, context);
  } else {
    await renderExcelOverview(container, context);
  }
}

/* =========================================================================
   1. Übersicht mit zwei klaren Tabs: Team-Tabellen (Links) & Eigene Tabellen
   ========================================================================= */

async function renderExcelOverview(container, context) {
  const allItems = await getActiveRecords(STORES.EXCEL);
  const links = allItems
    .filter((i) => i.kind === 'link')
    .sort((a, b) => String(a.title || '').localeCompare(String(b.title || ''), 'de', { sensitivity: 'base' }));

  const sheets = allItems.filter((i) => i.kind !== 'link');

  const renderLinksTab = (query = '') => {
    if (links.length === 0) {
      return `
        <section class="empty-state">
          <span class="empty-state__icon">${ICONS.link}</span>
          <h2 class="empty-state__title">Noch keine Team-Tabellen verknüpft</h2>
          <p class="empty-state__desc">
            Speichere direkte Links zu geteilten Live-Tabellen aus SharePoint, Microsoft Teams,
            OneDrive oder Google Sheets – ein Klick öffnet sie direkt im neuen Tab.
          </p>
          <div class="empty-state__actions">
            <button type="button" class="btn btn--primary" data-action-new-link>
              ${ICONS.plus}
              <span>Ersten Team-Link anlegen</span>
            </button>
          </div>
        </section>
      `;
    }

    const q = query.trim().toLowerCase();
    const filteredLinks = q
      ? links.filter((item) => String(item.title || '').toLowerCase().includes(q))
      : links;

    if (filteredLinks.length === 0) {
      return `
        <section class="empty-state">
          <span class="empty-state__icon">${ICONS.search}</span>
          <h2 class="empty-state__title">Keine Treffer für „${escapeHtml(query.trim())}“</h2>
          <p class="empty-state__desc">
            In „Geteilte Team-Tabellen“ wurde keine Tabelle mit diesem Namen gefunden.
          </p>
        </section>
      `;
    }

    return `
      <div class="doc-list" role="list">
        ${filteredLinks
          .map((item) => {
            const { provider, host } = detectLinkProvider(item.url || '');
            return `
              <article class="doc-row excel-link-row" role="listitem" data-link-id="${escapeHtml(item.id)}">
                <a
                  href="${escapeHtml(item.url)}"
                  target="_blank"
                  rel="noopener noreferrer"
                  class="doc-row__main excel-link-row__anchor"
                >
                  <span class="doc-row__icon doc-row__icon--folder">${ICONS.link}</span>
                  <div class="doc-row__body">
                    <div class="doc-row__title-line">
                      <span class="doc-row__title">${escapeHtml(item.title)}</span>
                      <span class="type-pill">${escapeHtml(provider)}</span>
                    </div>
                    <p class="doc-row__meta">${escapeHtml(host)}</p>
                    ${item.note ? `<p class="doc-row__snippet">${escapeHtml(item.note)}</p>` : ''}
                  </div>
                </a>
                <div class="doc-row__actions">
                  <a
                    href="${escapeHtml(item.url)}"
                    target="_blank"
                    rel="noopener noreferrer"
                    class="btn btn--secondary btn--sm"
                  >
                    ${ICONS.externalLink}
                    <span>Öffnen</span>
                  </a>
                  <button
                    type="button"
                    class="btn btn--ghost btn--sm btn--icon-only"
                    data-edit-link="${escapeHtml(item.id)}"
                    aria-label="Link ${escapeHtml(item.title)} bearbeiten"
                    title="Bearbeiten"
                  >
                    ${ICONS.edit}
                  </button>
                  <button
                    type="button"
                    class="btn btn--ghost btn--sm btn--icon-danger"
                    data-delete-excel="${escapeHtml(item.id)}"
                    aria-label="Link ${escapeHtml(item.title)} löschen"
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
    `;
  };

  const renderSheetsTab = (query = '') => {
    if (sheets.length === 0) {
      return `
        <section class="empty-state">
          <span class="empty-state__icon">${ICONS.excel}</span>
          <h2 class="empty-state__title">Noch keine eigenen Tabellen</h2>
          <p class="empty-state__desc">
            Erstelle eine eigene interaktive Tabelle mit Live-Formeln (=SUMME, =MITTELWERT, Grundrechenarten)
            oder importiere bestehende .xlsx- bzw. .csv-Dateien direkt in die App.
          </p>
          <div class="empty-state__actions">
            <button type="button" class="btn btn--primary" data-action-new-sheet>
              ${ICONS.plus}
              <span>Neue Tabelle anlegen</span>
            </button>
            <button type="button" class="btn btn--secondary" data-action-import-sheet>
              ${ICONS.upload}
              <span>.xlsx / .csv importieren</span>
            </button>
          </div>
        </section>
      `;
    }

    const q = query.trim().toLowerCase();
    const filteredSheets = q
      ? sheets.filter((sheet) => String(sheet.title || '').toLowerCase().includes(q))
      : sheets;

    if (filteredSheets.length === 0) {
      return `
        <section class="empty-state">
          <span class="empty-state__icon">${ICONS.search}</span>
          <h2 class="empty-state__title">Keine Treffer für „${escapeHtml(query.trim())}“</h2>
          <p class="empty-state__desc">
            In „Eigene Tabellen“ wurde keine Tabelle mit diesem Namen gefunden.
          </p>
        </section>
      `;
    }

    return `
      <div class="doc-list" role="list">
        ${filteredSheets
          .map((sheet) => {
            const rows = normalizeSheetGrid(sheet.rows);
            const rowCount = rows.length;
            const colCount = rows[0]?.length || 0;
            const formulaCount = rows
              .flat()
              .filter((cell) => isFormulaValue(cell)).length;

            return `
              <article class="doc-row" role="listitem" data-sheet-id="${escapeHtml(sheet.id)}">
                <button
                  type="button"
                  class="doc-row__main sheet-row-btn"
                  data-open-sheet="${escapeHtml(sheet.id)}"
                >
                  <span class="doc-row__icon doc-row__icon--folder">${ICONS.excel}</span>
                  <div class="doc-row__body">
                    <div class="doc-row__title-line">
                      <span class="doc-row__title">${escapeHtml(sheet.title || 'Unbenannte Tabelle')}</span>
                      <span class="size-pill">${rowCount} × ${colCount}</span>
                      ${
                        formulaCount > 0
                          ? `<span class="type-pill">${pluralizeDE(formulaCount, 'Formel', 'Formeln')}</span>`
                          : ''
                      }
                    </div>
                    <p class="doc-row__meta">
                      Zuletzt geändert am ${escapeHtml(formatDateTimeDE(sheet.updatedAt))}
                    </p>
                  </div>
                </button>
                <div class="doc-row__actions">
                  <button
                    type="button"
                    class="btn btn--secondary btn--sm"
                    data-open-sheet="${escapeHtml(sheet.id)}"
                  >
                    Öffnen
                  </button>
                  <button
                    type="button"
                    class="btn btn--ghost btn--sm btn--icon-only"
                    data-rename-sheet="${escapeHtml(sheet.id)}"
                    aria-label="Tabelle ${escapeHtml(sheet.title)} umbenennen"
                    title="Umbenennen"
                  >
                    ${ICONS.edit}
                  </button>
                  <button
                    type="button"
                    class="btn btn--ghost btn--sm btn--icon-danger"
                    data-delete-excel="${escapeHtml(sheet.id)}"
                    aria-label="Tabelle ${escapeHtml(sheet.title)} löschen"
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
    `;
  };

  const tabActionsHtml =
    activeTab === 'links'
      ? `
        <button type="button" class="btn btn--primary btn--sm" data-action-new-link>
          ${ICONS.plus}
          <span>Neuer Team-Link</span>
        </button>
      `
      : `
        <button type="button" class="btn btn--secondary btn--sm" data-action-import-sheet>
          ${ICONS.upload}
          <span>.xlsx / .csv importieren</span>
        </button>
        <button type="button" class="btn btn--primary btn--sm" data-action-new-sheet>
          ${ICONS.plus}
          <span>Neue Tabelle anlegen</span>
        </button>
      `;

  container.innerHTML = `
    <section class="view-header">
      <div>
        <p class="view-header__eyebrow">Tabellen &amp; Verknüpfungen</p>
        <h1 class="view-header__title">Tabellen</h1>
        <p class="view-header__subtitle">
          ${escapeHtml(pluralizeDE(links.length, 'Team-Link', 'Team-Links'))} ·
          ${escapeHtml(pluralizeDE(sheets.length, 'eigene Tabelle', 'eigene Tabellen'))}
        </p>
      </div>
      <div class="view-header__actions">
        ${tabActionsHtml}
        <input
          type="file"
          id="input-excel-import"
          class="sr-only-input"
          accept=".xlsx,.xls,.csv,text/csv,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
          aria-label="Tabellen- oder CSV-Datei importieren"
        >
      </div>
    </section>

    <div class="excel-tabs" role="tablist" aria-label="Tabellen-Bereiche">
      <button
        type="button"
        class="excel-tabs__btn ${activeTab === 'links' ? 'is-active' : ''}"
        role="tab"
        aria-selected="${activeTab === 'links' ? 'true' : 'false'}"
        data-excel-tab="links"
      >
        ${ICONS.link}
        <span>Geteilte Team-Tabellen</span>
        <span class="excel-tabs__count">${links.length}</span>
      </button>
      <button
        type="button"
        class="excel-tabs__btn ${activeTab === 'sheets' ? 'is-active' : ''}"
        role="tab"
        aria-selected="${activeTab === 'sheets' ? 'true' : 'false'}"
        data-excel-tab="sheets"
      >
        ${ICONS.excel}
        <span>Eigene Tabellen</span>
        <span class="excel-tabs__count">${sheets.length}</span>
      </button>
    </div>

    <div class="search-bar-wrap">
      <span class="search-bar__icon">${ICONS.search}</span>
      <input
        type="search"
        id="input-excel-search"
        class="form-control search-bar__input"
        placeholder="${
          activeTab === 'links'
            ? 'Geteilte Team-Tabellen nach Namen durchsuchen…'
            : 'Eigene Tabellen nach Namen durchsuchen…'
        }"
        value="${escapeHtml(excelSearchQuery)}"
        aria-label="${
          activeTab === 'links'
            ? 'Geteilte Team-Tabellen nach Namen durchsuchen'
            : 'Eigene Tabellen nach Namen durchsuchen'
        }"
      >
      <button
        type="button"
        class="btn btn--ghost btn--sm search-bar__clear"
        id="btn-clear-excel-search"
        ${excelSearchQuery ? '' : 'hidden'}
      >
        Zurücksetzen
      </button>
    </div>

    <section id="excel-tab-list-host" aria-label="${activeTab === 'links' ? 'Geteilte Team-Tabellen' : 'Eigene Tabellen'}">
      ${activeTab === 'links' ? renderLinksTab(excelSearchQuery) : renderSheetsTab(excelSearchQuery)}
    </section>
  `;

  const reloadOverview = () => renderExcelOverview(container, context);
  const listHost = container.querySelector('#excel-tab-list-host');
  const searchInput = container.querySelector('#input-excel-search');
  const clearSearchBtn = container.querySelector('#btn-clear-excel-search');
  const importInput = container.querySelector('#input-excel-import');

  const bindOverviewActions = (scope) => {
    scope.querySelectorAll('[data-action-new-link]').forEach((btn) => {
      btn.addEventListener('click', () => {
        openLinkFormModal({ link: null, onSaved: reloadOverview });
      });
    });

    scope.querySelectorAll('[data-edit-link]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const link = links.find((l) => l.id === btn.dataset.editLink);
        if (link) {
          openLinkFormModal({ link, onSaved: reloadOverview });
        }
      });
    });

    scope.querySelectorAll('[data-action-new-sheet]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const title = await showInputDialog({
          title: 'Neue eigene Tabelle anlegen',
          label: 'Tabellenname',
          placeholder: 'z. B. Arbeitszeiten, Subnetting, Hardware-Liste',
          confirmText: 'Tabelle erstellen'
        });
        if (!title) return;

        try {
          const created = await saveRecord(STORES.EXCEL, {
            kind: 'sheet',
            title,
            rows: createEmptyGrid(DEFAULT_ROWS, DEFAULT_COLS)
          });
          showToast(`Tabelle „${title}“ erstellt.`, { tone: 'success' });
          context.navigate(`tabellen/${created.id}`);
        } catch (err) {
          console.error('[Tabellen] Tabelle erstellen fehlgeschlagen:', err);
          showToast('Tabelle konnte nicht erstellt werden.', { tone: 'danger' });
        }
      });
    });

    scope.querySelectorAll('[data-action-import-sheet]').forEach((btn) => {
      btn.addEventListener('click', () => {
        if (!importInput) return;
        importInput.value = '';
        importInput.click();
      });
    });

    scope.querySelectorAll('[data-open-sheet]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const id = btn.dataset.openSheet;
        if (id) context.navigate(`tabellen/${id}`);
      });
    });

    scope.querySelectorAll('[data-rename-sheet]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const sheet = sheets.find((s) => s.id === btn.dataset.renameSheet);
        if (!sheet) return;
        const newTitle = await showInputDialog({
          title: 'Tabelle umbenennen',
          label: 'Neuer Tabellenname',
          initialValue: sheet.title || '',
          confirmText: 'Umbenennen'
        });
        if (!newTitle || newTitle === sheet.title) return;
        await saveRecord(STORES.EXCEL, { ...sheet, title: newTitle });
        showToast(`Tabelle in „${newTitle}“ umbenannt.`, { tone: 'success' });
        await reloadOverview();
      });
    });

    scope.querySelectorAll('[data-delete-excel]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const item = allItems.find((i) => i.id === btn.dataset.deleteExcel);
        if (!item) return;

        const label = item.kind === 'link' ? 'Team-Link' : 'Tabelle';
        const confirmed = await showConfirmDialog({
          title: `${label} „${item.title}“ löschen?`,
          message:
            'Der Eintrag wird in den Papierkorb verschoben und kann dort innerhalb von 14 Tagen wiederhergestellt werden.',
          confirmText: 'In den Papierkorb',
          cancelText: 'Abbrechen',
          destructive: true
        });
        if (!confirmed) return;

        await softDeleteRecord(STORES.EXCEL, item.id);
        showToast(`${label} in den Papierkorb verschoben.`, { tone: 'info' });
        await reloadOverview();
      });
    });
  };

  // Tab-Wechsel (setzt die Suche sauber zurück, damit der neue Bereich direkt vollständig sichtbar ist)
  container.querySelectorAll('[data-excel-tab]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const next = btn.dataset.excelTab === 'sheets' ? 'sheets' : 'links';
      if (next === activeTab) return;
      activeTab = next;
      excelSearchQuery = '';
      reloadOverview();
    });
  });

  // Live-Suche ausschließlich in der aktuell gewählten Kategorie (nach Tabellenname)
  const updateFilteredList = () => {
    if (!listHost) return;
    listHost.innerHTML =
      activeTab === 'links'
        ? renderLinksTab(excelSearchQuery)
        : renderSheetsTab(excelSearchQuery);
    if (clearSearchBtn) {
      clearSearchBtn.hidden = !excelSearchQuery;
    }
    bindOverviewActions(listHost);
  };

  if (searchInput) {
    searchInput.addEventListener('input', () => {
      excelSearchQuery = searchInput.value;
      updateFilteredList();
    });
  }

  if (clearSearchBtn && searchInput) {
    clearSearchBtn.addEventListener('click', () => {
      excelSearchQuery = '';
      searchInput.value = '';
      updateFilteredList();
      searchInput.focus();
    });
  }

  // Header-Buttons & Listen-Buttons binden
  const headerEl = container.querySelector('.view-header');
  if (headerEl) bindOverviewActions(headerEl);
  if (listHost) bindOverviewActions(listHost);

  if (importInput) {
    importInput.addEventListener('change', async () => {
      const file = importInput.files && importInput.files[0];
      if (!file) return;

      showToast(`Importiere „${file.name}“…`, { tone: 'info', duration: 2200 });
      try {
        const { title, rows } = await importSpreadsheetFile(file);
        const created = await saveRecord(STORES.EXCEL, {
          kind: 'sheet',
          title,
          rows
        });
        showToast(`„${title}“ erfolgreich importiert.`, { tone: 'success' });
        context.navigate(`tabellen/${created.id}`);
      } catch (err) {
        console.error('[Tabellen] Import fehlgeschlagen:', err);
        showToast(err.message || 'Datei konnte nicht importiert werden.', {
          tone: 'danger',
          duration: 5000
        });
      }
    });
  }
}

/* =========================================================================
   2. Interaktiver Tabellen-Editor (Live-Formeln, Zeilen/Spalten, Export)
   ========================================================================= */

async function renderSheetEditorView(container, sheetId, context) {
  const rawRecord = await getRecord(STORES.EXCEL, sheetId);

  if (!rawRecord || rawRecord.deletedAt !== null || rawRecord.kind === 'link') {
    container.innerHTML = `
      <section class="empty-state">
        <span class="empty-state__icon">${ICONS.excel}</span>
        <h2 class="empty-state__title">Tabelle nicht gefunden</h2>
        <p class="empty-state__desc">
          Diese Tabelle existiert nicht mehr oder wurde in den Papierkorb verschoben.
        </p>
        <div class="empty-state__actions">
          <button type="button" class="btn btn--primary" id="btn-back-excel">
            Zu den Tabellen
          </button>
        </div>
      </section>
    `;
    const backBtn = container.querySelector('#btn-back-excel');
    if (backBtn) backBtn.addEventListener('click', () => context.navigate('tabellen'));
    return;
  }

  let sheet = {
    ...rawRecord,
    kind: 'sheet',
    title: rawRecord.title || 'Unbenannte Tabelle',
    rows: normalizeSheetGrid(rawRecord.rows)
  };

  let selectedRow = 0;
  let selectedCol = 0;
  let editingCell = null; // { row, col } | null
  let dirty = false;
  let saveTimer = null;

  const setSaveStatus = (text) => {
    const el = container.querySelector('[data-sheet-save-status]');
    if (el) el.textContent = text;
  };

  const updateDimensionText = () => {
    const el = container.querySelector('[data-sheet-dimensions]');
    if (el) {
      const r = sheet.rows.length;
      const c = sheet.rows[0]?.length || 0;
      el.textContent = `${pluralizeDE(r, 'Zeile', 'Zeilen')} × ${pluralizeDE(c, 'Spalte', 'Spalten')}`;
    }
  };

  const persistSheetNow = async () => {
    if (!dirty) return;
    if (saveTimer) {
      window.clearTimeout(saveTimer);
      saveTimer = null;
    }
    try {
      const saved = await saveRecord(STORES.EXCEL, sheet);
      sheet = { ...saved, kind: 'sheet', rows: normalizeSheetGrid(saved.rows) };
      dirty = false;
      setSaveStatus(`Automatisch gespeichert · ${formatTimeDE(sheet.updatedAt)}`);
    } catch (err) {
      console.error('[Excel] Auto-Save fehlgeschlagen:', err);
      setSaveStatus('Speichern fehlgeschlagen');
      showToast('Änderungen konnten nicht gespeichert werden.', { tone: 'danger' });
    }
  };

  const scheduleSheetSave = (immediate = false) => {
    dirty = true;
    setSaveStatus('Speichert…');
    if (saveTimer) window.clearTimeout(saveTimer);
    if (immediate) {
      persistSheetNow();
    } else {
      saveTimer = window.setTimeout(persistSheetNow, 300);
    }
  };

  const syncFormulaBar = () => {
    const coordEl = container.querySelector('#sheet-active-coord');
    const fxInput = container.querySelector('#sheet-formula-input');
    if (coordEl) {
      coordEl.textContent = formatCellCoord(selectedRow, selectedCol);
    }
    if (fxInput && document.activeElement !== fxInput) {
      fxInput.value = sheet.rows[selectedRow]?.[selectedCol] ?? '';
    }
  };

  /**
   * Aktualisiert nur die berechneten Anzeigewerte & Klassen aller Zellen im DOM (ohne Fokusverlust).
   */
  const refreshCalculatedDisplay = () => {
    const { displayGrid, errorGrid } = evaluateSheet(sheet.rows);
    const cells = container.querySelectorAll('td.sheet-cell');
    cells.forEach((td) => {
      const r = Number(td.dataset.row);
      const c = Number(td.dataset.col);
      const raw = sheet.rows[r]?.[c] ?? '';
      const isFormula = isFormulaValue(raw);
      const isError = Boolean(errorGrid[r]?.[c]);
      const isSelected = r === selectedRow && c === selectedCol;
      const isEditing = editingCell && editingCell.row === r && editingCell.col === c;

      td.classList.toggle('is-selected', isSelected);
      td.classList.toggle('is-formula', isFormula);
      td.classList.toggle('is-error', isError);

      if (!isEditing) {
        const displayEl = td.querySelector('.sheet-cell__value');
        if (displayEl) {
          displayEl.textContent = displayGrid[r]?.[c] ?? '';
        }
      }
    });

    // Aktive Spalten- & Zeilenköpfe hervorheben
    container.querySelectorAll('th.sheet-col-head').forEach((th) => {
      th.classList.toggle('is-selected', Number(th.dataset.col) === selectedCol);
    });
    container.querySelectorAll('th.sheet-row-head').forEach((th) => {
      th.classList.toggle('is-selected', Number(th.dataset.row) === selectedRow);
    });

    syncFormulaBar();
  };

  const commitInlineEdit = (r, c, newValue) => {
    const prev = sheet.rows[r]?.[c] ?? '';
    if (sheet.rows[r]) {
      sheet.rows[r][c] = newValue;
    }
    editingCell = null;

    const td = container.querySelector(`td.sheet-cell[data-row="${r}"][data-col="${c}"]`);
    if (td) {
      td.classList.remove('is-editing');
      td.innerHTML = `<span class="sheet-cell__value"></span>`;
    }

    refreshCalculatedDisplay();
    if (newValue !== prev) {
      scheduleSheetSave(false);
    }
  };

  const startInlineEdit = (r, c, initialText = null) => {
    if (r < 0 || r >= sheet.rows.length || c < 0 || c >= (sheet.rows[0]?.length || 0)) return;

    // Vorherige aktive Zelle zuerst abschließen
    if (editingCell && (editingCell.row !== r || editingCell.col !== c)) {
      const prevInput = container.querySelector('td.sheet-cell.is-editing input');
      if (prevInput) {
        commitInlineEdit(editingCell.row, editingCell.col, prevInput.value);
      }
    }

    selectedRow = r;
    selectedCol = c;
    editingCell = { row: r, col: c };
    refreshCalculatedDisplay();

    const td = container.querySelector(`td.sheet-cell[data-row="${r}"][data-col="${c}"]`);
    if (!td) return;

    const originalValue = sheet.rows[r]?.[c] ?? '';
    const startVal = initialText !== null ? initialText : originalValue;

    td.classList.add('is-editing');
    td.innerHTML = `<input type="text" class="sheet-cell__input" aria-label="Zelle ${formatCellCoord(r, c)}">`;

    const input = td.querySelector('input');
    if (!input) return;
    input.value = startVal;
    input.focus();
    input.setSelectionRange(startVal.length, startVal.length);

    let finished = false;

    const finish = (save, moveDir = null) => {
      if (finished) return;
      finished = true;
      commitInlineEdit(r, c, save ? input.value : originalValue);

      if (moveDir === 'down') {
        const nextR = Math.min(sheet.rows.length - 1, r + 1);
        selectedRow = nextR;
        selectedCol = c;
        refreshCalculatedDisplay();
      } else if (moveDir === 'right') {
        const nextC = Math.min((sheet.rows[0]?.length || 1) - 1, c + 1);
        selectedRow = r;
        selectedCol = nextC;
        refreshCalculatedDisplay();
      } else if (moveDir === 'left') {
        const prevC = Math.max(0, c - 1);
        selectedRow = r;
        selectedCol = prevC;
        refreshCalculatedDisplay();
      }
    };

    input.addEventListener('input', () => {
      const fxInput = container.querySelector('#sheet-formula-input');
      if (fxInput) fxInput.value = input.value;
    });

    input.addEventListener('keydown', (event) => {
      if (event.key === 'Enter') {
        event.preventDefault();
        finish(true, 'down');
      } else if (event.key === 'Tab') {
        event.preventDefault();
        finish(true, event.shiftKey ? 'left' : 'right');
      } else if (event.key === 'Escape') {
        event.preventDefault();
        finish(false, null);
      }
    });

    input.addEventListener('blur', () => {
      finish(true, null);
    });
  };

  const renderGridTable = () => {
    const gridHost = container.querySelector('#sheet-grid-host');
    if (!gridHost) return;

    const rowCount = sheet.rows.length;
    const colCount = sheet.rows[0]?.length || 0;
    selectedRow = Math.min(selectedRow, Math.max(0, rowCount - 1));
    selectedCol = Math.min(selectedCol, Math.max(0, colCount - 1));
    editingCell = null;

    const { displayGrid, errorGrid } = evaluateSheet(sheet.rows);

    const colHeaders = Array.from({ length: colCount }, (_, c) => `
      <th scope="col" class="sheet-col-head ${c === selectedCol ? 'is-selected' : ''}" data-col="${c}">
        ${indexToCol(c)}
      </th>
    `).join('');

    const bodyRows = Array.from({ length: rowCount }, (_, r) => {
      const cellsHtml = Array.from({ length: colCount }, (_, c) => {
        const raw = sheet.rows[r]?.[c] ?? '';
        const isFormula = isFormulaValue(raw);
        const isError = Boolean(errorGrid[r]?.[c]);
        const isSelected = r === selectedRow && c === selectedCol;
        const displayVal = displayGrid[r]?.[c] ?? '';

        return `
          <td
            class="sheet-cell ${isSelected ? 'is-selected' : ''} ${isFormula ? 'is-formula' : ''} ${isError ? 'is-error' : ''}"
            data-row="${r}"
            data-col="${c}"
            tabindex="0"
            aria-label="Zelle ${formatCellCoord(r, c)}"
          >
            <span class="sheet-cell__value">${escapeHtml(displayVal)}</span>
          </td>
        `;
      }).join('');

      return `
        <tr>
          <th scope="row" class="sheet-row-head ${r === selectedRow ? 'is-selected' : ''}" data-row="${r}">
            ${r + 1}
          </th>
          ${cellsHtml}
        </tr>
      `;
    }).join('');

    gridHost.innerHTML = `
      <table class="sheet-table" aria-label="${escapeHtml(sheet.title)}">
        <thead>
          <tr>
            <th class="sheet-corner" aria-hidden="true">#</th>
            ${colHeaders}
          </tr>
        </thead>
        <tbody>
          ${bodyRows}
        </tbody>
      </table>
    `;

    gridHost.querySelectorAll('td.sheet-cell').forEach((td) => {
      td.addEventListener('click', () => {
        const r = Number(td.dataset.row);
        const c = Number(td.dataset.col);
        if (editingCell && editingCell.row === r && editingCell.col === c) return;
        startInlineEdit(r, c);
      });

      td.addEventListener('keydown', (event) => {
        if (td.classList.contains('is-editing')) return;
        const r = Number(td.dataset.row);
        const c = Number(td.dataset.col);
        if (event.key === 'Enter' || event.key === 'F2') {
          event.preventDefault();
          startInlineEdit(r, c);
        } else if (event.key === 'Backspace' || event.key === 'Delete') {
          event.preventDefault();
          sheet.rows[r][c] = '';
          refreshCalculatedDisplay();
          scheduleSheetSave(false);
        }
      });
    });

    updateDimensionText();
    syncFormulaBar();
  };

  container.innerHTML = `
    <div class="detail-topbar">
      <button type="button" class="btn btn--ghost btn--sm" id="btn-back-to-excel">
        ${ICONS.arrowLeft}
        <span>Tabellen</span>
      </button>
      <span class="save-indicator" data-sheet-save-status>
        Gespeichert · ${escapeHtml(formatTimeDE(sheet.updatedAt))}
      </span>
    </div>

    <section class="card week-detail-header">
      <div class="week-detail-header__top">
        <div>
          <p class="view-header__eyebrow">Eigene Tabelle · Live-Formeln</p>
          <div class="sheet-title-row">
            <h1 class="view-header__title" id="sheet-title-heading">${escapeHtml(sheet.title)}</h1>
            <button
              type="button"
              class="btn btn--ghost btn--sm btn--icon-only"
              id="btn-rename-active-sheet"
              aria-label="Tabelle umbenennen"
              title="Umbenennen"
            >
              ${ICONS.edit}
            </button>
          </div>
          <p class="view-header__subtitle" data-sheet-dimensions></p>
        </div>

        <div class="week-detail-header__actions">
          <button type="button" class="btn btn--secondary btn--sm" id="btn-export-csv">
            ${ICONS.download}
            <span>Als .csv exportieren</span>
          </button>
          <button type="button" class="btn btn--primary btn--sm" id="btn-export-xlsx">
            ${ICONS.download}
            <span>Als .xlsx exportieren</span>
          </button>
          <button
            type="button"
            class="btn btn--danger btn--sm"
            id="btn-delete-active-sheet"
            title="Tabelle in den Papierkorb verschieben"
          >
            ${ICONS.papierkorb}
            <span>Löschen</span>
          </button>
        </div>
      </div>

      <div class="sheet-toolbar">
        <div class="sheet-toolbar__group" role="group" aria-label="Zeilen und Spalten anpassen">
          <button type="button" class="btn btn--secondary btn--sm" id="btn-add-row">
            ${ICONS.plus}
            <span>Zeile</span>
          </button>
          <button type="button" class="btn btn--ghost btn--sm" id="btn-remove-row">
            ${ICONS.minus}
            <span>Zeile</span>
          </button>
          <button type="button" class="btn btn--secondary btn--sm" id="btn-add-col">
            ${ICONS.plus}
            <span>Spalte</span>
          </button>
          <button type="button" class="btn btn--ghost btn--sm" id="btn-remove-col">
            ${ICONS.minus}
            <span>Spalte</span>
          </button>
        </div>
        <span class="sheet-toolbar__hint">
          Formeln: <code>=SUMME(A1:A5)</code>, <code>=MITTELWERT(A1:A5)</code>, <code>=A1+B1</code>
        </span>
      </div>

      <div class="formula-bar">
        <span class="formula-bar__coord" id="sheet-active-coord">A1</span>
        <span class="formula-bar__fx" aria-hidden="true">fx</span>
        <input
          type="text"
          id="sheet-formula-input"
          class="form-control form-control--sm formula-bar__input"
          placeholder="Wert oder Formel eingeben (z. B. =SUMME(A1:A5))"
          autocomplete="off"
          aria-label="Formelleiste für ausgewählte Zelle"
        >
      </div>
    </section>

    <section class="sheet-scroll-wrap" id="sheet-grid-host"></section>
  `;

  renderGridTable();

  const flushBeforeLeave = async () => {
    if (editingCell) {
      const openInput = container.querySelector('td.sheet-cell.is-editing input');
      if (openInput) {
        commitInlineEdit(editingCell.row, editingCell.col, openInput.value);
      }
    }
    await persistSheetNow();
  };

  if (context.registerCleanup) {
    context.registerCleanup(flushBeforeLeave);
  }

  // Formelleiste (fx) synchronisiert mit der aktiven Zelle
  const fxInput = container.querySelector('#sheet-formula-input');
  if (fxInput) {
    fxInput.addEventListener('input', () => {
      if (sheet.rows[selectedRow]) {
        sheet.rows[selectedRow][selectedCol] = fxInput.value;
        refreshCalculatedDisplay();
        scheduleSheetSave(false);
      }
    });

    fxInput.addEventListener('keydown', (event) => {
      if (event.key === 'Enter') {
        event.preventDefault();
        fxInput.blur();
        persistSheetNow();
      }
    });

    fxInput.addEventListener('blur', () => {
      persistSheetNow();
    });
  }

  // Zeilen & Spalten hinzufügen / entfernen
  const addRowBtn = container.querySelector('#btn-add-row');
  const removeRowBtn = container.querySelector('#btn-remove-row');
  const addColBtn = container.querySelector('#btn-add-col');
  const removeColBtn = container.querySelector('#btn-remove-col');

  if (addRowBtn) {
    addRowBtn.addEventListener('click', () => {
      const colCount = sheet.rows[0]?.length || 1;
      sheet.rows.push(Array(colCount).fill(''));
      renderGridTable();
      scheduleSheetSave(true);
    });
  }

  if (removeRowBtn) {
    removeRowBtn.addEventListener('click', () => {
      if (sheet.rows.length <= 1) {
        showToast('Mindestens eine Zeile muss erhalten bleiben.', { tone: 'warning' });
        return;
      }
      sheet.rows.pop();
      renderGridTable();
      scheduleSheetSave(true);
    });
  }

  if (addColBtn) {
    addColBtn.addEventListener('click', () => {
      for (const row of sheet.rows) {
        row.push('');
      }
      renderGridTable();
      scheduleSheetSave(true);
    });
  }

  if (removeColBtn) {
    removeColBtn.addEventListener('click', () => {
      const colCount = sheet.rows[0]?.length || 0;
      if (colCount <= 1) {
        showToast('Mindestens eine Spalte muss erhalten bleiben.', { tone: 'warning' });
        return;
      }
      for (const row of sheet.rows) {
        row.pop();
      }
      renderGridTable();
      scheduleSheetSave(true);
    });
  }

  // Zurück zu den Tabellen
  const backBtn = container.querySelector('#btn-back-to-excel');
  if (backBtn) {
    backBtn.addEventListener('click', async () => {
      await flushBeforeLeave();
      activeTab = 'sheets';
      context.navigate('tabellen');
    });
  }

  // Tabelle umbenennen
  const renameBtn = container.querySelector('#btn-rename-active-sheet');
  if (renameBtn) {
    renameBtn.addEventListener('click', async () => {
      const newTitle = await showInputDialog({
        title: 'Tabelle umbenennen',
        label: 'Neuer Tabellenname',
        initialValue: sheet.title,
        confirmText: 'Umbenennen'
      });
      if (!newTitle || newTitle === sheet.title) return;
      sheet.title = newTitle;
      const heading = container.querySelector('#sheet-title-heading');
      if (heading) heading.textContent = newTitle;
      scheduleSheetSave(true);
      showToast(`Tabelle in „${newTitle}“ umbenannt.`, { tone: 'success' });
    });
  }

  // Export als .csv
  const csvBtn = container.querySelector('#btn-export-csv');
  if (csvBtn) {
    csvBtn.addEventListener('click', async () => {
      await flushBeforeLeave();
      try {
        const fileName = exportSheetToCSV(sheet);
        showToast(`CSV „${fileName}“ heruntergeladen.`, { tone: 'success' });
      } catch (err) {
        console.error('[Excel] CSV-Export fehlgeschlagen:', err);
        showToast('CSV-Export fehlgeschlagen.', { tone: 'danger' });
      }
    });
  }

  // Export als .xlsx (via SheetJS)
  const xlsxBtn = container.querySelector('#btn-export-xlsx');
  if (xlsxBtn) {
    xlsxBtn.addEventListener('click', async () => {
      await flushBeforeLeave();
      xlsxBtn.disabled = true;
      const originalHtml = xlsxBtn.innerHTML;
      xlsxBtn.innerHTML = `${ICONS.download}<span>Exportiere…</span>`;
      try {
        const fileName = await exportSheetToXLSX(sheet);
        showToast(`Tabelle „${fileName}“ heruntergeladen.`, { tone: 'success' });
      } catch (err) {
        console.error('[Tabellen] XLSX-Export fehlgeschlagen:', err);
        showToast(err.message || 'XLSX-Export fehlgeschlagen.', { tone: 'danger', duration: 5000 });
      } finally {
        xlsxBtn.disabled = false;
        xlsxBtn.innerHTML = originalHtml;
      }
    });
  }

  // Löschen in den 14-Tage-Papierkorb
  const deleteBtn = container.querySelector('#btn-delete-active-sheet');
  if (deleteBtn) {
    deleteBtn.addEventListener('click', async () => {
      const confirmed = await showConfirmDialog({
        title: `Tabelle „${sheet.title}“ löschen?`,
        message:
          'Die Tabelle wird in den Papierkorb verschoben und kann dort innerhalb von 14 Tagen wiederhergestellt werden.',
        confirmText: 'In den Papierkorb',
        cancelText: 'Abbrechen',
        destructive: true
      });
      if (!confirmed) return;

      if (saveTimer) {
        window.clearTimeout(saveTimer);
        saveTimer = null;
      }
      dirty = false;
      await softDeleteRecord(STORES.EXCEL, sheet.id);
      showToast(`Tabelle „${sheet.title}“ in den Papierkorb verschoben.`, { tone: 'info' });
      activeTab = 'sheets';
      context.navigate('tabellen');
    });
  }
}
