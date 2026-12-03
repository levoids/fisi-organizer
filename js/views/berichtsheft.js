/**
 * Berichtsheft-Bereich (Phase 2):
 * 1. Dauerhafte Schnellnotizen in IndexedDB inkl. Kopier-Button
 * 2. Wochenübersicht (anlegen, automatisch nach Datum sortiert, Status Entwurf/Fertig/Abgegeben, Soft-Delete in Papierkorb)
 * 3. Tagesansicht (Mo–Fr, optional Samstag, Tagestyp, Tätigkeiten, manuelles leeres Stundenfeld, Auto-Save)
 * 4. Kopieren als Text & clientseitiger PDF-Export via jsPDF
 */

import {
  STORES,
  getActiveRecords,
  getRecord,
  getSetting,
  saveRecord,
  setSetting,
  softDeleteRecord
} from '../db.js';
import {
  addDaysToIsoDate,
  formatShortDateDE,
  formatTimeDE,
  getISOWeekFromDateString,
  getISOWeekInfo,
  getISOWeeksInYear,
  getWeekDateRange,
  normalizeBerichtsheftStatus,
  pluralizeDE
} from '../date-utils.js';
import {
  calculateWeekHours,
  copyTextToClipboard,
  exportWeekToPDF,
  exportWeeksBatchToPDF,
  formatHoursDE,
  formatWeekAsPlainText
} from '../pdf-export.js';
import {
  TURNUS_LABEL,
  buildTurnusAwareWeekDays,
  getTurnusCBlockByWeekKey,
  getWeekDisplayMeta,
  getWochenplanWeekByKey,
  isBerlinPublicHoliday,
  isTurnusCFreeDay,
  loadVacations,
  openWochenplanModal
} from '../school-schedule.js';
import { ICONS, escapeHtml, showConfirmDialog, showInputDialog, showToast } from '../ui.js';

const QUICK_NOTES_KEY = 'berichtsheftQuickNotes';
const SNIPPETS_KEY = 'berichtsheftSnippets';

export const BERICHTSHEFT_STATUSES = Object.freeze(['Entwurf', 'Fertig', 'Abgegeben']);
export const DAY_TYPES = Object.freeze(['Betrieb', 'Berufsschule', 'Urlaub', 'Krank']);

const WEEKDAY_TEMPLATES = [
  { key: 'mon', label: 'Montag', offset: 0 },
  { key: 'tue', label: 'Dienstag', offset: 1 },
  { key: 'wed', label: 'Mittwoch', offset: 2 },
  { key: 'thu', label: 'Donnerstag', offset: 3 },
  { key: 'fri', label: 'Freitag', offset: 4 }
];

const SATURDAY_TEMPLATE = { key: 'sat', label: 'Samstag', offset: 5 };

function getStatusClass(status) {
  const canonical = normalizeBerichtsheftStatus(status);
  if (canonical === 'Fertig') return 'fertig';
  if (canonical === 'Abgegeben') return 'abgegeben';
  return 'entwurf';
}

function createDefaultDays(startDate) {
  return buildTurnusAwareWeekDays(startDate);
}

/**
 * Stellt sicher, dass jeder Berichtsheft-Datensatz eine vollständige Tagesstruktur hat.
 * @param {object} rawRecord
 */
function ensureWeekStructure(rawRecord) {
  const fallbackInfo = getISOWeekInfo();
  const year = Number(rawRecord.year) || fallbackInfo.isoYear;
  const week = Number(rawRecord.week) || fallbackInfo.week;
  const range = getWeekDateRange(year, week);
  const startDate = rawRecord.startDate || range.startDate;
  const endDate = rawRecord.endDate || range.endDate;
  const weekKey = rawRecord.weekKey || `${year}-W${String(week).padStart(2, '0')}`;

  let days;
  if (Array.isArray(rawRecord.days) && rawRecord.days.length > 0) {
    days = rawRecord.days.map((day, idx) => ({
      key: day.key || (idx < 5 ? WEEKDAY_TEMPLATES[idx].key : 'sat'),
      label: day.label || (idx < 5 ? WEEKDAY_TEMPLATES[idx].label : 'Samstag'),
      date: day.date || (startDate ? addDaysToIsoDate(startDate, idx) : ''),
      type: DAY_TYPES.includes(day.type) ? day.type : 'Betrieb',
      content: typeof day.content === 'string' ? day.content : '',
      hours: day.hours !== undefined && day.hours !== null ? String(day.hours) : ''
    }));
  } else {
    days = createDefaultDays(startDate);
  }

  return {
    ...rawRecord,
    year,
    week,
    weekKey,
    title: rawRecord.title || `KW ${week} / ${year}`,
    startDate,
    endDate,
    status: normalizeBerichtsheftStatus(rawRecord.status),
    days
  };
}

/**
 * Sortiert Wochen absteigend nach Datum (neueste Woche zuerst).
 */
function sortWeeksByDateDesc(weeks) {
  return [...weeks].sort((a, b) => {
    const dateA = a.startDate || '';
    const dateB = b.startDate || '';
    if (dateA !== dateB) {
      return dateB.localeCompare(dateA);
    }
    return String(b.weekKey || '').localeCompare(String(a.weekKey || ''));
  });
}

/**
 * Bindet das Schnellnotizen-Textfeld mit debounced Auto-Save & Kopier-Button an IndexedDB.
 * @param {HTMLElement} root
 * @returns {() => Promise<void>} Flush-Funktion bei Ansichts-Wechsel
 */
function bindQuickNotesWidget(root) {
  const textarea = root.querySelector('[data-quick-notes-input]');
  const copyBtn = root.querySelector('[data-quick-notes-copy]');
  const statusEl = root.querySelector('[data-quick-notes-status]');

  let saveTimer = null;
  let dirty = false;
  let lastSavedValue = textarea ? textarea.value : '';

  const persistNow = async () => {
    if (!textarea || !dirty) return;
    if (saveTimer) {
      window.clearTimeout(saveTimer);
      saveTimer = null;
    }
    const nextValue = textarea.value;
    if (nextValue === lastSavedValue) {
      dirty = false;
      return;
    }
    try {
      await setSetting(QUICK_NOTES_KEY, nextValue);
      lastSavedValue = nextValue;
      dirty = false;
      if (statusEl) {
        statusEl.textContent = `Gespeichert · ${formatTimeDE(Date.now())}`;
      }
    } catch (err) {
      console.error('[Schnellnotizen] Speichern fehlgeschlagen:', err);
      if (statusEl) {
        statusEl.textContent = 'Fehler beim Speichern';
      }
    }
  };

  if (textarea) {
    textarea.addEventListener('input', () => {
      dirty = true;
      if (statusEl) {
        statusEl.textContent = 'Speichert…';
      }
      if (saveTimer) window.clearTimeout(saveTimer);
      saveTimer = window.setTimeout(persistNow, 350);
    });

    textarea.addEventListener('blur', () => {
      persistNow();
    });
  }

  if (copyBtn && textarea) {
    copyBtn.addEventListener('click', async () => {
      const content = textarea.value.trim();
      if (!content) {
        showToast('Keine Schnellnotizen zum Kopieren vorhanden.', { tone: 'warning' });
        return;
      }
      try {
        await copyTextToClipboard(textarea.value);
        showToast('Schnellnotizen in die Zwischenablage kopiert.', { tone: 'success' });
      } catch (err) {
        console.error('[Schnellnotizen] Kopieren fehlgeschlagen:', err);
        showToast('Kopieren fehlgeschlagen.', { tone: 'danger' });
      }
    });
  }

  return persistNow;
}

/**
 * Rendert den Berichtsheft-Bereich (entweder Wochenübersicht oder Tagesansicht einer Woche).
 * @param {HTMLElement} container
 * @param {{ navigate: (route: string) => void, subId?: string | null, registerCleanup?: (fn: () => Promise<void> | void) => void }} context
 */
export async function renderBerichtsheftView(container, context) {
  if (context.subId) {
    await renderWeekDetailView(container, context.subId, context);
  } else {
    await renderWeeksOverview(container, context);
  }
}

/* =========================================================================
   1. Wochenübersicht + Schnellnotizen
   ========================================================================= */

async function renderWeeksOverview(container, context) {
  const [rawWeeks, quickNotes] = await Promise.all([
    getActiveRecords(STORES.BERICHTSHEFT),
    getSetting(QUICK_NOTES_KEY, ''),
    loadVacations()
  ]);

  const weeks = sortWeeksByDateDesc(rawWeeks.map(ensureWeekStructure));
  const currentInfo = getISOWeekInfo();
  const currentRange = getWeekDateRange(currentInfo.isoYear, currentInfo.week);

  const weekCardsHtml =
    weeks.length === 0
      ? `
        <div class="empty-state">
          <span class="empty-state__icon">${ICONS.berichtsheft}</span>
          <h2 class="empty-state__title">Noch keine Berichtsheft-Wochen</h2>
          <p class="empty-state__desc">
            Lege deine erste Kalenderwoche an, um tägliche Tätigkeiten, Tagestypen und Stunden
            strukturiert zu erfassen und als PDF zu exportieren.
          </p>
          <div class="empty-state__actions">
            <button type="button" class="btn btn--primary" data-open-new-week>
              ${ICONS.plus}
              <span>Erste Woche anlegen (${escapeHtml(currentInfo.label)})</span>
            </button>
          </div>
        </div>
      `
      : `
        <div class="week-list" role="list">
          ${weeks
            .map((week) => {
              const status = normalizeBerichtsheftStatus(week.status);
              const statusClass = getStatusClass(status);
              const { total, hasAnyHours } = calculateWeekHours(week.days);
              const filledDays = week.days.filter((d) => String(d.content || '').trim().length > 0).length;
              const isCurrentWeek = week.weekKey === currentInfo.weekKey;
              const turnusBlock = getTurnusCBlockByWeekKey(week.weekKey);
              const hoursText = hasAnyHours ? `${formatHoursDE(total)} Std.` : 'Stunden offen';

              return `
                <article class="week-card" role="listitem" data-week-id="${escapeHtml(week.id)}">
                  <button
                    type="button"
                    class="week-card__main"
                    data-open-week="${escapeHtml(week.id)}"
                  >
                    <div class="week-card__top">
                      <div class="week-card__heading">
                        <span class="week-card__kw">KW ${escapeHtml(week.week)} / ${escapeHtml(week.year)}</span>
                        ${isCurrentWeek ? '<span class="current-week-tag">Aktuelle KW</span>' : ''}
                        ${turnusBlock ? `<span class="school-week-tag">${TURNUS_LABEL} · Berufsschule</span>` : ''}
                      </div>
                      <span class="status-badge status-badge--${statusClass}">
                        <span class="status-badge__dot" aria-hidden="true"></span>
                        <span>${escapeHtml(status)}</span>
                      </span>
                    </div>
                    <p class="week-card__range">
                      ${escapeHtml(formatShortDateDE(week.startDate))} – ${escapeHtml(formatShortDateDE(week.endDate))}
                    </p>
                    <div class="week-card__meta">
                      <span>${filledDays} / ${week.days.length} Tage ausgefüllt</span>
                      <span>·</span>
                      <span>${escapeHtml(hoursText)}</span>
                    </div>
                  </button>
                  <div class="week-card__side-actions">
                    <button
                      type="button"
                      class="btn btn--secondary btn--sm"
                      data-open-week="${escapeHtml(week.id)}"
                    >
                      Öffnen
                    </button>
                    <button
                      type="button"
                      class="btn btn--ghost btn--sm btn--icon-danger"
                      data-delete-week="${escapeHtml(week.id)}"
                      aria-label="KW ${escapeHtml(week.week)} in den Papierkorb verschieben"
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

  container.innerHTML = `
    <section class="view-header">
      <div>
        <p class="view-header__eyebrow">${escapeHtml(currentInfo.label)} · Ausbildungsnachweise</p>
        <h1 class="view-header__title">Berichtsheft</h1>
        <p class="view-header__subtitle">
          ${
            weeks.length > 0
              ? `${pluralizeDE(weeks.length, 'Woche', 'Wochen')} lokal gespeichert · automatisch nach Datum sortiert.`
              : 'Wochenberichte erfassen, kopieren und als druckfertiges PDF exportieren.'
          }
        </p>
      </div>
      <div class="view-header__actions">
        ${
          weeks.length > 0
            ? `
              <button type="button" class="btn btn--secondary btn--sm" id="btn-batch-pdf">
                ${ICONS.filePdf}
                <span>Sammel-PDF</span>
              </button>
            `
            : ''
        }
        <button type="button" class="btn btn--secondary btn--sm" id="btn-open-blockplan">
          ${ICONS.calendar}
          <span>Wochenplan (${TURNUS_LABEL})</span>
        </button>
        <button type="button" class="btn btn--primary btn--sm" id="btn-toggle-new-week" data-open-new-week>
          ${ICONS.plus}
          <span>Neue Woche anlegen</span>
        </button>
      </div>
    </section>

    <section class="card new-week-panel" id="new-week-panel" hidden aria-labelledby="new-week-title">
      <div class="card__header new-week-panel__header">
        <div>
          <h2 id="new-week-title" class="card__title">Neue Berichtsheft-Woche anlegen</h2>
          <p class="card__desc">
            Wähle Kalenderwoche und Zeitraum – Tagestypen werden nach dem Wochenplan (${TURNUS_LABEL}) vorausgewählt, Stundenfelder bleiben leer.
          </p>
        </div>
        <button type="button" class="btn btn--ghost btn--sm" id="btn-close-new-week">Abbrechen</button>
      </div>
      <form id="form-new-week" class="new-week-form">
        <div class="form-grid">
          <div class="form-field">
            <label class="form-label" for="nw-week">Kalenderwoche (KW)</label>
            <input
              type="number"
              id="nw-week"
              class="form-control"
              min="1"
              max="53"
              required
              value="${currentInfo.week}"
            >
          </div>
          <div class="form-field">
            <label class="form-label" for="nw-year">Jahr</label>
            <input
              type="number"
              id="nw-year"
              class="form-control"
              min="2020"
              max="2040"
              required
              value="${currentInfo.isoYear}"
            >
          </div>
          <div class="form-field">
            <label class="form-label" for="nw-start">Datum von (Montag)</label>
            <input
              type="date"
              id="nw-start"
              class="form-control"
              required
              value="${currentRange.startDate}"
            >
          </div>
          <div class="form-field">
            <label class="form-label" for="nw-end">Datum bis</label>
            <input
              type="date"
              id="nw-end"
              class="form-control"
              required
              value="${currentRange.endDate}"
            >
          </div>
        </div>
        <p class="turnus-preview-hint" id="nw-turnus-hint"></p>
        <div class="new-week-form__footer">
          <div class="form-field form-field--inline">
            <label class="form-label" for="nw-status">Startstatus</label>
            <select id="nw-status" class="form-control">
              ${BERICHTSHEFT_STATUSES.map(
                (st) => `<option value="${st}" ${st === 'Entwurf' ? 'selected' : ''}>${st}</option>`
              ).join('')}
            </select>
          </div>
          <button type="submit" class="btn btn--primary">
            ${ICONS.plus}
            <span>Woche erstellen &amp; öffnen</span>
          </button>
        </div>
      </form>
    </section>

    <div class="berichtsheft-layout">
      <section class="berichtsheft-layout__weeks" aria-label="Wochenübersicht">
        ${weekCardsHtml}
      </section>

      <aside class="card quick-notes-card" aria-labelledby="quick-notes-title">
        <div class="quick-notes-card__header">
          <div>
            <h2 id="quick-notes-title" class="card__title">Schnellnotizen</h2>
            <p class="card__desc">Stichpunkte für zwischendurch – dauerhaft gespeichert.</p>
          </div>
          <button type="button" class="btn btn--secondary btn--sm" data-quick-notes-copy>
            ${ICONS.copy}
            <span>Kopieren</span>
          </button>
        </div>
        <textarea
          class="form-control quick-notes-card__textarea"
          data-quick-notes-input
          rows="10"
          placeholder="- VLAN-Konfiguration am Switch angepasst&#10;- DNS-Fehler im Labor analysiert&#10;- Berufsschule: Subnetting-Übung"
          aria-label="Schnellnotizen für das Berichtsheft"
        >${escapeHtml(quickNotes)}</textarea>
        <div class="quick-notes-card__footer">
          <span class="save-indicator" data-quick-notes-status>Automatisch gespeichert</span>
        </div>
      </aside>
    </div>
  `;

  // Schnellnotizen binden + Cleanup registrieren
  const flushQuickNotes = bindQuickNotesWidget(container);
  if (context.registerCleanup) {
    context.registerCleanup(flushQuickNotes);
  }

  // Sammel-PDF-Export-Modal
  const batchPdfBtn = container.querySelector('#btn-batch-pdf');
  if (batchPdfBtn) {
    batchPdfBtn.addEventListener('click', () => {
      openBatchPdfModal(weeks);
    });
  }

  // Wochenplan-Modal öffnen
  const blockplanBtn = container.querySelector('#btn-open-blockplan');
  if (blockplanBtn) {
    blockplanBtn.addEventListener('click', () => {
      openWochenplanModal({
        navigate: context.navigate,
        onChanged: () => updateTurnusPreviewHint()
      });
    });
  }

  // Neue Woche Formular öffnen/schließen
  const panel = container.querySelector('#new-week-panel');
  const closeBtn = container.querySelector('#btn-close-new-week');
  const weekInput = container.querySelector('#nw-week');
  const yearInput = container.querySelector('#nw-year');
  const startInput = container.querySelector('#nw-start');
  const endInput = container.querySelector('#nw-end');
  const statusInput = container.querySelector('#nw-status');
  const turnusHintEl = container.querySelector('#nw-turnus-hint');
  const form = container.querySelector('#form-new-week');

  const updateTurnusPreviewHint = () => {
    if (!turnusHintEl || !yearInput || !weekInput) return;
    const yr = Number(yearInput.value);
    const wk = Number(weekInput.value);
    if (!yr || !wk) {
      turnusHintEl.textContent = '';
      return;
    }
    const wkKey = `${yr}-W${String(wk).padStart(2, '0')}`;
    const planWeek = getWochenplanWeekByKey(wkKey);
    const block = getTurnusCBlockByWeekKey(wkKey);
    const meta = planWeek ? getWeekDisplayMeta(planWeek) : null;
    const noteSuffix = meta?.compactNote ? ` (${meta.compactNote})` : '';

    if (meta && meta.vacationState === 'full') {
      turnusHintEl.className = 'turnus-preview-hint turnus-preview-hint--vacation';
      turnusHintEl.textContent = `Urlaubswoche: Tage werden automatisch auf „Urlaub“ gesetzt${noteSuffix}.`;
    } else if (block) {
      turnusHintEl.className = 'turnus-preview-hint turnus-preview-hint--school';
      turnusHintEl.textContent = `${TURNUS_LABEL} · Berufsschulwoche: ${pluralizeDE(block.schoolDates.length, 'Tag wird', 'Tage werden')} automatisch auf „Berufsschule“ gesetzt${noteSuffix}.`;
    } else {
      turnusHintEl.className = 'turnus-preview-hint';
      turnusHintEl.textContent = `Betriebswoche: Tage werden automatisch auf „Betrieb“ gesetzt${noteSuffix}.`;
    }
  };

  updateTurnusPreviewHint();

  const syncDatesFromWeek = () => {
    const yr = Number(yearInput.value);
    if (!yr || yr < 2020 || yr > 2040) return;
    const maxW = getISOWeeksInYear(yr);
    const rawWk = Number(weekInput.value);
    if (!rawWk || rawWk < 1 || rawWk > maxW) return;
    const range = getWeekDateRange(yr, rawWk);
    startInput.value = range.startDate;
    endInput.value = range.endDate;
    updateTurnusPreviewHint();
  };

  const syncWeekFromStartDate = () => {
    const info = getISOWeekFromDateString(startInput.value);
    if (!info) return;
    weekInput.value = String(info.week);
    yearInput.value = String(info.isoYear);
    const range = getWeekDateRange(info.isoYear, info.week);
    // Datum bis automatisch auf den Freitag derselben Woche (bzw. +4 Tage) anpassen
    endInput.value =
      startInput.value === range.startDate
        ? range.endDate
        : addDaysToIsoDate(startInput.value, 4);
    updateTurnusPreviewHint();
  };

  const syncWeekFromEndDate = () => {
    const info = getISOWeekFromDateString(endInput.value);
    if (!info) return;
    weekInput.value = String(info.week);
    yearInput.value = String(info.isoYear);
    const startInfo = getISOWeekFromDateString(startInput.value);
    if (!startInfo || startInfo.weekKey !== info.weekKey || endInput.value < startInput.value) {
      const range = getWeekDateRange(info.isoYear, info.week);
      startInput.value = range.startDate;
    }
    updateTurnusPreviewHint();
  };

  if (weekInput && yearInput) {
    weekInput.addEventListener('input', syncDatesFromWeek);
    weekInput.addEventListener('change', syncDatesFromWeek);
    yearInput.addEventListener('input', syncDatesFromWeek);
    yearInput.addEventListener('change', syncDatesFromWeek);
  }

  if (startInput) {
    startInput.addEventListener('input', syncWeekFromStartDate);
    startInput.addEventListener('change', syncWeekFromStartDate);
  }

  if (endInput) {
    endInput.addEventListener('input', syncWeekFromEndDate);
    endInput.addEventListener('change', syncWeekFromEndDate);
  }

  container.querySelectorAll('[data-open-new-week]').forEach((btn) => {
    btn.addEventListener('click', () => {
      if (!panel) return;
      panel.hidden = false;
      panel.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
      if (weekInput) weekInput.focus();
    });
  });

  if (closeBtn && panel) {
    closeBtn.addEventListener('click', () => {
      panel.hidden = true;
    });
  }

  if (form) {
    form.addEventListener('submit', async (event) => {
      event.preventDefault();
      const year = Number(yearInput.value);
      const maxWeeks = getISOWeeksInYear(year);
      const week = Number(weekInput.value);
      const startDate = startInput.value;
      const endDate = endInput.value;
      const status = normalizeBerichtsheftStatus(statusInput.value);

      if (!year || !week || week < 1 || week > maxWeeks) {
        showToast(`Bitte eine gültige Kalenderwoche (1–${maxWeeks}) angeben.`, { tone: 'warning' });
        return;
      }
      if (!startDate || !endDate || endDate < startDate) {
        showToast('Das Enddatum darf nicht vor dem Startdatum liegen.', { tone: 'warning' });
        return;
      }

      const weekKey = `${year}-W${String(week).padStart(2, '0')}`;
      const existing = weeks.find((w) => w.weekKey === weekKey);
      if (existing) {
        const openExisting = await showConfirmDialog({
          title: `KW ${week} / ${year} existiert bereits`,
          message:
            'Für diese Kalenderwoche gibt es bereits einen aktiven Eintrag. Möchtest du die vorhandene Woche direkt öffnen?',
          confirmText: 'Vorhandene öffnen',
          cancelText: 'Abbrechen'
        });
        if (openExisting) {
          await flushQuickNotes();
          context.navigate(`berichtsheft/${existing.id}`);
        }
        return;
      }

      try {
        const created = await saveRecord(STORES.BERICHTSHEFT, {
          year,
          week,
          weekKey,
          title: `KW ${week} / ${year}`,
          startDate,
          endDate,
          status,
          days: createDefaultDays(startDate)
        });
        await flushQuickNotes();
        showToast(`KW ${week} / ${year} angelegt.`, { tone: 'success' });
        context.navigate(`berichtsheft/${created.id}`);
      } catch (err) {
        console.error('[Berichtsheft] Woche anlegen fehlgeschlagen:', err);
        showToast('Woche konnte nicht angelegt werden.', { tone: 'danger' });
      }
    });
  }

  // Woche öffnen
  container.querySelectorAll('[data-open-week]').forEach((el) => {
    el.addEventListener('click', async () => {
      const id = el.dataset.openWeek;
      if (!id) return;
      await flushQuickNotes();
      context.navigate(`berichtsheft/${id}`);
    });
  });

  // Woche löschen -> Soft-Delete in 14-Tage-Papierkorb
  container.querySelectorAll('[data-delete-week]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const id = btn.dataset.deleteWeek;
      const targetWeek = weeks.find((w) => w.id === id);
      if (!targetWeek) return;

      const confirmed = await showConfirmDialog({
        title: `KW ${targetWeek.week} / ${targetWeek.year} löschen?`,
        message:
          'Die Woche wird in den Papierkorb verschoben und kann dort innerhalb von 14 Tagen wiederhergestellt werden.',
        confirmText: 'In den Papierkorb',
        cancelText: 'Abbrechen',
        destructive: true
      });
      if (!confirmed) return;

      try {
        await softDeleteRecord(STORES.BERICHTSHEFT, targetWeek.id);
        showToast(`KW ${targetWeek.week} / ${targetWeek.year} in den Papierkorb verschoben.`, {
          tone: 'info'
        });
        await renderWeeksOverview(container, context);
      } catch (err) {
        console.error('[Berichtsheft] Löschen fehlgeschlagen:', err);
        showToast('Woche konnte nicht gelöscht werden.', { tone: 'danger' });
      }
    });
  });
}

/* =========================================================================
   1b. Sammel-PDF-Export-Modal (mehrere Wochen als 1 PDF)
   ========================================================================= */

function openBatchPdfModal(weeks) {
  const root = document.getElementById('modal-root');
  if (!root || !Array.isArray(weeks) || weeks.length === 0) return;

  const previouslyFocused = document.activeElement;
  const selectedIds = new Set(weeks.slice(0, 4).map((w) => w.id));

  const backdrop = document.createElement('div');
  backdrop.className = 'modal-backdrop';

  const render = () => {
    const count = selectedIds.size;
    backdrop.innerHTML = `
      <div class="modal-dialog modal-dialog--batch-pdf" role="dialog" aria-modal="true" aria-labelledby="batch-pdf-title">
        <div class="preview-modal__header">
          <div class="preview-modal__meta">
            <h2 id="batch-pdf-title" class="modal-dialog__title">Sammel-PDF exportieren</h2>
            <p class="preview-modal__subtitle">
              Wähle die Wochen aus, die chronologisch in einer gemeinsamen PDF gebündelt werden sollen.
            </p>
          </div>
          <button type="button" class="btn btn--ghost btn--sm" data-bp-close>Schließen</button>
        </div>

        <div class="wochenplan-filters" role="group" aria-label="Schnellauswahl">
          <button type="button" class="wochenplan-filter-btn" data-bp-preset="all">Alle (${weeks.length})</button>
          <button type="button" class="wochenplan-filter-btn" data-bp-preset="ready">Fertig / Abgegeben</button>
          <button type="button" class="wochenplan-filter-btn" data-bp-preset="last4">Letzte 4</button>
          <button type="button" class="wochenplan-filter-btn" data-bp-preset="none">Keine</button>
        </div>

        <div class="batch-pdf-list">
          ${weeks
            .map((w) => {
              const checked = selectedIds.has(w.id);
              const status = normalizeBerichtsheftStatus(w.status);
              return `
                <label class="batch-pdf-item ${checked ? 'is-checked' : ''}">
                  <input type="checkbox" data-bp-check="${escapeHtml(w.id)}" ${checked ? 'checked' : ''}>
                  <span class="batch-pdf-item__main">
                    <strong>KW ${escapeHtml(w.week)} / ${escapeHtml(w.year)}</strong>
                    <span class="batch-pdf-item__range">${escapeHtml(formatShortDateDE(w.startDate))} – ${escapeHtml(formatShortDateDE(w.endDate))}</span>
                  </span>
                  <span class="status-badge status-badge--${getStatusClass(status)}">
                    <span class="status-badge__dot" aria-hidden="true"></span>
                    <span>${escapeHtml(status)}</span>
                  </span>
                </label>
              `;
            })
            .join('')}
        </div>

        <div class="modal-dialog__actions">
          <button type="button" class="btn btn--ghost btn--sm" data-bp-close>Abbrechen</button>
          <button type="button" class="btn btn--primary" id="btn-run-batch-pdf" ${count === 0 ? 'disabled' : ''}>
            ${ICONS.filePdf}
            <span>${pluralizeDE(count, 'Woche', 'Wochen')} als PDF exportieren</span>
          </button>
        </div>
      </div>
    `;
  };

  render();
  root.innerHTML = '';
  root.appendChild(backdrop);

  const close = () => {
    document.removeEventListener('keydown', onKeyDown);
    backdrop.classList.remove('is-visible');
    window.setTimeout(() => {
      if (backdrop.parentNode === root) root.innerHTML = '';
      if (previouslyFocused && typeof previouslyFocused.focus === 'function') {
        previouslyFocused.focus();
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

  backdrop.addEventListener('change', (ev) => {
    const cb = ev.target.closest('[data-bp-check]');
    if (!cb) return;
    const id = cb.dataset.bpCheck;
    if (cb.checked) selectedIds.add(id);
    else selectedIds.delete(id);
    render();
  });

  backdrop.addEventListener('click', async (ev) => {
    if (ev.target === backdrop || ev.target.closest('[data-bp-close]')) {
      close();
      return;
    }

    const presetBtn = ev.target.closest('[data-bp-preset]');
    if (presetBtn) {
      const preset = presetBtn.dataset.bpPreset;
      selectedIds.clear();
      if (preset === 'all') {
        weeks.forEach((w) => selectedIds.add(w.id));
      } else if (preset === 'ready') {
        weeks
          .filter((w) => {
            const st = normalizeBerichtsheftStatus(w.status);
            return st === 'Fertig' || st === 'Abgegeben';
          })
          .forEach((w) => selectedIds.add(w.id));
      } else if (preset === 'last4') {
        weeks.slice(0, 4).forEach((w) => selectedIds.add(w.id));
      }
      render();
      return;
    }

    const runBtn = ev.target.closest('#btn-run-batch-pdf');
    if (runBtn && !runBtn.disabled) {
      const chosen = weeks.filter((w) => selectedIds.has(w.id));
      if (chosen.length === 0) return;
      runBtn.disabled = true;
      runBtn.innerHTML = `${ICONS.filePdf}<span>Erstelle PDF…</span>`;
      try {
        const fileName = await exportWeeksBatchToPDF(chosen);
        close();
        showToast(`Sammel-PDF „${fileName}“ heruntergeladen.`, { tone: 'success' });
      } catch (err) {
        console.error('[Berichtsheft] Sammel-PDF fehlgeschlagen:', err);
        showToast(err?.message || 'Sammel-PDF konnte nicht erstellt werden.', {
          tone: 'danger',
          duration: 5000
        });
        render();
      }
    }
  });

  requestAnimationFrame(() => backdrop.classList.add('is-visible'));
}

/* =========================================================================
   2. Tagesansicht einer geöffneten Woche (Auto-Save, Kopieren, PDF-Export)
   ========================================================================= */

async function renderWeekDetailView(container, weekId, context) {
  const [rawRecord, quickNotes, rawSnippets] = await Promise.all([
    getRecord(STORES.BERICHTSHEFT, weekId),
    getSetting(QUICK_NOTES_KEY, ''),
    getSetting(SNIPPETS_KEY, [])
  ]);

  if (!rawRecord || rawRecord.deletedAt !== null) {
    container.innerHTML = `
      <section class="empty-state">
        <span class="empty-state__icon">${ICONS.berichtsheft}</span>
        <h2 class="empty-state__title">Woche nicht gefunden</h2>
        <p class="empty-state__desc">
          Dieser Berichtsheft-Eintrag existiert nicht mehr oder befindet sich im Papierkorb.
        </p>
        <div class="empty-state__actions">
          <button type="button" class="btn btn--primary" id="btn-back-overview">
            Zur Wochenübersicht
          </button>
        </div>
      </section>
    `;
    const backBtn = container.querySelector('#btn-back-overview');
    if (backBtn) {
      backBtn.addEventListener('click', () => context.navigate('berichtsheft'));
    }
    return;
  }

  let week = ensureWeekStructure(rawRecord);
  let snippets = Array.isArray(rawSnippets)
    ? rawSnippets.filter((s) => s && typeof s.text === 'string' && s.text.trim())
    : [];
  let lastFocusedDayIndex = 0;
  let saveTimer = null;
  let dirty = false;

  const updateSummaryBar = () => {
    const hoursBadge = container.querySelector('[data-week-hours-summary]');
    const filledBadge = container.querySelector('[data-week-filled-summary]');
    const { total, hasAnyHours } = calculateWeekHours(week.days);
    const filledCount = week.days.filter((d) => String(d.content || '').trim().length > 0).length;

    if (hoursBadge) {
      hoursBadge.textContent = hasAnyHours
        ? `Gesamtstunden: ${formatHoursDE(total)} Std.`
        : 'Noch keine Stunden eingetragen';
    }
    if (filledBadge) {
      filledBadge.textContent = `${filledCount} von ${week.days.length} Tagen ausgefüllt`;
    }
  };

  const setSaveStatus = (text) => {
    const el = container.querySelector('[data-week-save-status]');
    if (el) el.textContent = text;
  };

  const persistWeekNow = async () => {
    if (!dirty) return;
    if (saveTimer) {
      window.clearTimeout(saveTimer);
      saveTimer = null;
    }
    try {
      const saved = await saveRecord(STORES.BERICHTSHEFT, week);
      week = ensureWeekStructure(saved);
      dirty = false;
      setSaveStatus(`Automatisch gespeichert · ${formatTimeDE(week.updatedAt)}`);
    } catch (err) {
      console.error('[Berichtsheft] Auto-Save fehlgeschlagen:', err);
      setSaveStatus('Speichern fehlgeschlagen');
      showToast('Änderungen konnten nicht gespeichert werden.', { tone: 'danger' });
    }
  };

  const scheduleWeekSave = (immediate = false) => {
    dirty = true;
    setSaveStatus('Speichert…');
    if (saveTimer) window.clearTimeout(saveTimer);
    if (immediate) {
      persistWeekNow();
    } else {
      saveTimer = window.setTimeout(persistWeekNow, 350);
    }
  };

  const renderDaysSection = () => {
    const daysHost = container.querySelector('#week-days-container');
    if (!daysHost) return;

    const hasSaturday = week.days.some((d) => d.key === 'sat');

    daysHost.innerHTML = `
      <div class="day-list">
        ${week.days
          .map((day, index) => {
            const isSaturday = day.key === 'sat';
            const isPublicHoliday = isBerlinPublicHoliday(day.date);
            const isFreeSchoolDay = !isPublicHoliday && isTurnusCFreeDay(day.date);
            const freeLabel = isPublicHoliday ? 'frei' : isFreeSchoolDay ? 'unterrichtsfrei' : '';
            return `
              <article class="card day-card" data-day-index="${index}">
                <div class="day-card__header">
                  <div>
                    <h2 class="day-card__title">${escapeHtml(day.label)}</h2>
                    <p class="day-card__date">${escapeHtml(formatShortDateDE(day.date))}</p>
                    ${freeLabel ? `<p class="day-card__free-note">${freeLabel}</p>` : ''}
                  </div>
                  <div class="day-card__controls">
                    <div class="day-control">
                      <label class="day-control__label" for="day-type-${index}">Typ</label>
                      <select
                        id="day-type-${index}"
                        class="form-control form-control--sm"
                        data-day-field="type"
                        data-day-index="${index}"
                      >
                        ${DAY_TYPES.map(
                          (t) => `<option value="${t}" ${day.type === t ? 'selected' : ''}>${t}</option>`
                        ).join('')}
                      </select>
                    </div>
                    <div class="day-control day-control--hours">
                      <label class="day-control__label" for="day-hours-${index}">Stunden</label>
                      <input
                        type="text"
                        inputmode="decimal"
                        id="day-hours-${index}"
                        class="form-control form-control--sm"
                        data-day-field="hours"
                        data-day-index="${index}"
                        placeholder="z. B. 8"
                        autocomplete="off"
                        value="${escapeHtml(day.hours)}"
                      >
                    </div>
                    ${
                      isSaturday
                        ? `
                          <button
                            type="button"
                            class="btn btn--ghost btn--sm"
                            id="btn-remove-saturday"
                            title="Samstag entfernen"
                          >
                            Entfernen
                          </button>
                        `
                        : ''
                    }
                  </div>
                </div>
                <div class="day-card__body">
                  <label class="sr-only-input" for="day-content-${index}">
                    Tätigkeiten am ${escapeHtml(day.label)}
                  </label>
                  <textarea
                    id="day-content-${index}"
                    class="form-control day-card__textarea"
                    data-day-field="content"
                    data-day-index="${index}"
                    rows="4"
                    placeholder="Tätigkeiten, Themen und Aufgaben für ${escapeHtml(day.label)} eintragen…"
                  >${escapeHtml(day.content)}</textarea>
                </div>
              </article>
            `;
          })
          .join('')}
      </div>

      ${
        !hasSaturday
          ? `
            <div class="add-saturday-bar">
              <button type="button" class="btn btn--secondary" id="btn-add-saturday">
                ${ICONS.plus}
                <span>Samstag optional hinzufügen</span>
              </button>
            </div>
          `
          : ''
      }
    `;

    // Feld-Events für jeden Tag
    daysHost.querySelectorAll('[data-day-field]').forEach((input) => {
      const idx = Number(input.dataset.dayIndex);
      const field = input.dataset.dayField;

      const handleUpdate = (immediate) => {
        if (!week.days[idx]) return;
        week.days[idx][field] = input.value;
        updateSummaryBar();
        scheduleWeekSave(immediate);
      };

      if (field === 'type') {
        input.addEventListener('change', () => handleUpdate(true));
      } else {
        if (field === 'content') {
          input.addEventListener('focus', () => {
            lastFocusedDayIndex = idx;
          });
        }
        input.addEventListener('input', () => handleUpdate(false));
        input.addEventListener('blur', () => persistWeekNow());
      }
    });

    // Samstag hinzufügen
    const addSatBtn = daysHost.querySelector('#btn-add-saturday');
    if (addSatBtn) {
      addSatBtn.addEventListener('click', () => {
        const satDate = addDaysToIsoDate(week.startDate, SATURDAY_TEMPLATE.offset);
        week.days.push({
          key: SATURDAY_TEMPLATE.key,
          label: SATURDAY_TEMPLATE.label,
          date: satDate,
          type: 'Betrieb',
          content: '',
          hours: '' // Niemals vorausfüllen
        });
        // Falls endDate bisher auf Freitag lag, sauber auf Samstag erweitern
        const fridayDate = addDaysToIsoDate(week.startDate, 4);
        if (week.endDate === fridayDate) {
          week.endDate = satDate;
          const rangeEl = container.querySelector('[data-week-range-text]');
          if (rangeEl) {
            rangeEl.textContent = `${formatShortDateDE(week.startDate)} – ${formatShortDateDE(week.endDate)}`;
          }
        }
        renderDaysSection();
        updateSummaryBar();
        scheduleWeekSave(true);
        showToast('Samstag hinzugefügt.', { tone: 'info' });
      });
    }

    // Samstag entfernen
    const removeSatBtn = daysHost.querySelector('#btn-remove-saturday');
    if (removeSatBtn) {
      removeSatBtn.addEventListener('click', async () => {
        const satDay = week.days.find((d) => d.key === 'sat');
        const hasContent =
          satDay && (String(satDay.content || '').trim().length > 0 || String(satDay.hours || '').trim().length > 0);

        if (hasContent) {
          const ok = await showConfirmDialog({
            title: 'Samstag entfernen?',
            message: 'Die eingetragenen Inhalte und Stunden für Samstag werden aus dieser Woche entfernt.',
            confirmText: 'Samstag entfernen',
            cancelText: 'Abbrechen',
            destructive: true
          });
          if (!ok) return;
        }

        const satDate = addDaysToIsoDate(week.startDate, SATURDAY_TEMPLATE.offset);
        const fridayDate = addDaysToIsoDate(week.startDate, 4);
        week.days = week.days.filter((d) => d.key !== 'sat');
        if (week.endDate === satDate) {
          week.endDate = fridayDate;
          const rangeEl = container.querySelector('[data-week-range-text]');
          if (rangeEl) {
            rangeEl.textContent = `${formatShortDateDE(week.startDate)} – ${formatShortDateDE(week.endDate)}`;
          }
        }
        renderDaysSection();
        updateSummaryBar();
        scheduleWeekSave(true);
        showToast('Samstag entfernt.', { tone: 'info' });
      });
    }
  };

  const activeTurnusBlock = getTurnusCBlockByWeekKey(week.weekKey);

  container.innerHTML = `
    <div class="detail-topbar">
      <button type="button" class="btn btn--ghost btn--sm" id="btn-back-to-weeks">
        ${ICONS.arrowLeft}
        <span>Wochenübersicht</span>
      </button>
      <span class="save-indicator" data-week-save-status>
        Gespeichert · ${escapeHtml(formatTimeDE(week.updatedAt))}
      </span>
    </div>

    <section class="card week-detail-header">
      <div class="week-detail-header__top">
        <div>
          <p class="view-header__eyebrow">
            Tagesansicht · Berichtsheft${activeTurnusBlock ? ` · ${TURNUS_LABEL} (Berufsschule)` : ''}
          </p>
          <div class="week-card__heading">
            <h1 class="view-header__title">KW ${escapeHtml(week.week)} / ${escapeHtml(week.year)}</h1>
            ${activeTurnusBlock ? `<span class="school-week-tag">${TURNUS_LABEL} · Berufsschule</span>` : ''}
          </div>
          <p class="view-header__subtitle" data-week-range-text>
            ${escapeHtml(formatShortDateDE(week.startDate))} – ${escapeHtml(formatShortDateDE(week.endDate))}
          </p>
        </div>

        <div class="week-detail-header__actions">
          <button type="button" class="btn btn--secondary btn--sm" id="btn-copy-week">
            ${ICONS.copy}
            <span>Woche kopieren</span>
          </button>
          <button type="button" class="btn btn--primary btn--sm" id="btn-export-pdf">
            ${ICONS.filePdf}
            <span>Als PDF exportieren</span>
          </button>
          <button
            type="button"
            class="btn btn--danger btn--sm"
            id="btn-delete-current-week"
            title="Woche in den Papierkorb verschieben"
          >
            ${ICONS.papierkorb}
            <span>Löschen</span>
          </button>
        </div>
      </div>

      <div class="week-detail-header__bar">
        <div class="status-segmented" role="group" aria-label="Wochenstatus wählen">
          ${BERICHTSHEFT_STATUSES.map((st) => {
            const cls = getStatusClass(st);
            const active = week.status === st;
            return `
              <button
                type="button"
                class="status-segmented__btn status-segmented__btn--${cls} ${active ? 'is-active' : ''}"
                data-set-status="${st}"
                aria-pressed="${active ? 'true' : 'false'}"
              >
                <span class="status-badge__dot" aria-hidden="true"></span>
                <span>${st}</span>
              </button>
            `;
          }).join('')}
        </div>

        <div class="week-detail-header__summary">
          <span data-week-filled-summary></span>
          <span>·</span>
          <span data-week-hours-summary></span>
        </div>
      </div>
    </section>

    <details class="card quick-notes-drawer">
      <summary class="quick-notes-drawer__summary">
        <span>Schnellnotizen einblenden</span>
        <span class="quick-notes-drawer__hint">Zum Nachschauen &amp; Übernehmen während des Schreibens</span>
      </summary>
      <div class="quick-notes-drawer__content">
        <div class="quick-notes-card__header">
          <span class="save-indicator" data-quick-notes-status>Synchron mit Übersicht</span>
          <button type="button" class="btn btn--secondary btn--sm" data-quick-notes-copy>
            ${ICONS.copy}
            <span>Kopieren</span>
          </button>
        </div>
        <textarea
          class="form-control quick-notes-card__textarea"
          data-quick-notes-input
          rows="4"
          placeholder="Schnellnotizen für zwischendurch…"
          aria-label="Schnellnotizen"
        >${escapeHtml(quickNotes)}</textarea>
      </div>
    </details>

    <section class="card snippets-bar" aria-label="Textbausteine">
      <div class="snippets-bar__header">
        <span class="snippets-bar__title">Textbausteine</span>
        <button type="button" class="btn btn--ghost btn--sm" id="btn-add-snippet">
          ${ICONS.plus}
          <span>Baustein</span>
        </button>
      </div>
      <div class="snippets-bar__list" id="snippets-list-host"></div>
    </section>

    <section id="week-days-container" aria-label="Tage der Woche"></section>
  `;

  renderDaysSection();
  updateSummaryBar();

  // Textbausteine rendern & binden
  const snippetsHost = container.querySelector('#snippets-list-host');
  const renderSnippetsBar = () => {
    if (!snippetsHost) return;
    if (snippets.length === 0) {
      snippetsHost.innerHTML =
        '<span class="snippets-bar__empty">Noch keine Textbausteine – klicke auf „+ Baustein“, um wiederkehrende Tätigkeiten per Klick einzufügen.</span>';
      return;
    }
    snippetsHost.innerHTML = snippets
      .map(
        (sn) => `
          <span class="snippet-chip">
            <button
              type="button"
              class="snippet-chip__insert"
              data-insert-snippet="${escapeHtml(sn.id)}"
              title="In den aktuellen Tag einfügen"
            >
              + ${escapeHtml(sn.text)}
            </button>
            <button
              type="button"
              class="snippet-chip__remove"
              data-remove-snippet="${escapeHtml(sn.id)}"
              aria-label="Baustein entfernen"
              title="Entfernen"
            >×</button>
          </span>
        `
      )
      .join('');
  };

  renderSnippetsBar();

  if (snippetsHost) {
    snippetsHost.addEventListener('click', async (ev) => {
      const insertBtn = ev.target.closest('[data-insert-snippet]');
      if (insertBtn) {
        const sn = snippets.find((s) => s.id === insertBtn.dataset.insertSnippet);
        if (!sn) return;
        const targetIdx =
          lastFocusedDayIndex >= 0 && lastFocusedDayIndex < week.days.length
            ? lastFocusedDayIndex
            : 0;
        const textarea = container.querySelector(`#day-content-${targetIdx}`);
        const currentText = String(week.days[targetIdx]?.content || '');
        const nextText = currentText.trim()
          ? `${currentText.replace(/\s+$/, '')}\n${sn.text}`
          : sn.text;
        week.days[targetIdx].content = nextText;
        if (textarea) {
          textarea.value = nextText;
          textarea.focus();
          textarea.selectionStart = textarea.selectionEnd = nextText.length;
        }
        updateSummaryBar();
        scheduleWeekSave(true);
        showToast(`In ${week.days[targetIdx].label} eingefügt.`, { tone: 'success', duration: 1800 });
        return;
      }

      const removeBtn = ev.target.closest('[data-remove-snippet]');
      if (removeBtn) {
        const id = removeBtn.dataset.removeSnippet;
        snippets = snippets.filter((s) => s.id !== id);
        await setSetting(SNIPPETS_KEY, snippets);
        renderSnippetsBar();
        showToast('Textbaustein entfernt.', { tone: 'info' });
      }
    });
  }

  const addSnippetBtn = container.querySelector('#btn-add-snippet');
  if (addSnippetBtn) {
    addSnippetBtn.addEventListener('click', async () => {
      const text = await showInputDialog({
        title: 'Neuer Textbaustein',
        label: 'Tätigkeit / Vorlage',
        placeholder: 'z. B. Ticketsystem bearbeitet und Support-Anfragen gelöst',
        confirmText: 'Speichern'
      });
      const clean = String(text || '').trim();
      if (!clean) return;
      const id = `sn_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
      snippets = [...snippets, { id, text: clean }];
      await setSetting(SNIPPETS_KEY, snippets);
      renderSnippetsBar();
      showToast('Textbaustein gespeichert.', { tone: 'success' });
    });
  }

  const flushQuickNotes = bindQuickNotesWidget(container);

  const flushAll = async () => {
    await Promise.all([persistWeekNow(), flushQuickNotes()]);
  };

  if (context.registerCleanup) {
    context.registerCleanup(flushAll);
  }

  // Zurück zur Wochenübersicht
  const backBtn = container.querySelector('#btn-back-to-weeks');
  if (backBtn) {
    backBtn.addEventListener('click', async () => {
      await flushAll();
      context.navigate('berichtsheft');
    });
  }

  // Status wechseln (speichert sofort & aktualisiert Startseite/Erinnerung automatisch)
  container.querySelectorAll('[data-set-status]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const nextStatus = normalizeBerichtsheftStatus(btn.dataset.setStatus);
      week.status = nextStatus;

      container.querySelectorAll('[data-set-status]').forEach((b) => {
        const isSelected = b.dataset.setStatus === nextStatus;
        b.classList.toggle('is-active', isSelected);
        b.setAttribute('aria-pressed', isSelected ? 'true' : 'false');
      });

      scheduleWeekSave(true);
      showToast(`Status auf „${nextStatus}“ gesetzt.`, { tone: 'success' });
    });
  });

  // Woche als Text kopieren
  const copyWeekBtn = container.querySelector('#btn-copy-week');
  if (copyWeekBtn) {
    copyWeekBtn.addEventListener('click', async () => {
      await persistWeekNow();
      try {
        const text = formatWeekAsPlainText(week);
        await copyTextToClipboard(text);
        showToast(`KW ${week.week}/${week.year} sauber formatiert kopiert.`, { tone: 'success' });
      } catch (err) {
        console.error('[Berichtsheft] Kopieren fehlgeschlagen:', err);
        showToast('Woche konnte nicht in die Zwischenablage kopiert werden.', { tone: 'danger' });
      }
    });
  }

  // Als PDF exportieren (clientseitig via jsPDF)
  const pdfBtn = container.querySelector('#btn-export-pdf');
  if (pdfBtn) {
    pdfBtn.addEventListener('click', async () => {
      await persistWeekNow();
      pdfBtn.disabled = true;
      const originalHtml = pdfBtn.innerHTML;
      pdfBtn.innerHTML = `${ICONS.filePdf}<span>Erstelle PDF…</span>`;
      try {
        const fileName = await exportWeekToPDF(week);
        showToast(`PDF „${fileName}“ wurde erstellt.`, { tone: 'success' });
      } catch (err) {
        console.error('[Berichtsheft] PDF-Export fehlgeschlagen:', err);
        showToast(err.message || 'PDF-Export fehlgeschlagen.', { tone: 'danger', duration: 5000 });
      } finally {
        pdfBtn.disabled = false;
        pdfBtn.innerHTML = originalHtml;
      }
    });
  }

  // Woche löschen -> 14-Tage-Papierkorb
  const deleteBtn = container.querySelector('#btn-delete-current-week');
  if (deleteBtn) {
    deleteBtn.addEventListener('click', async () => {
      const confirmed = await showConfirmDialog({
        title: `KW ${week.week} / ${week.year} löschen?`,
        message:
          'Die Woche wird in den Papierkorb verschoben und kann dort innerhalb von 14 Tagen wiederhergestellt werden.',
        confirmText: 'In den Papierkorb',
        cancelText: 'Abbrechen',
        destructive: true
      });
      if (!confirmed) return;

      try {
        if (saveTimer) {
          window.clearTimeout(saveTimer);
          saveTimer = null;
        }
        dirty = false;
        await softDeleteRecord(STORES.BERICHTSHEFT, week.id);
        await flushQuickNotes();
        showToast(`KW ${week.week} / ${week.year} in den Papierkorb verschoben.`, { tone: 'info' });
        context.navigate('berichtsheft');
      } catch (err) {
        console.error('[Berichtsheft] Löschen fehlgeschlagen:', err);
        showToast('Woche konnte nicht gelöscht werden.', { tone: 'danger' });
      }
    });
  }
}
