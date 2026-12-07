/**
 * Startseite (Dashboard):
 * - 4 Hauptkacheln mit dynamischen Status-Infos direkt aus IndexedDB
 * - Dezenter Erinnerungs-Banner von Donnerstag bis Sonntag bei fehlendem
 *   oder noch als „Entwurf“ markiertem Berichtsheft der aktuellen Kalenderwoche.
 */

import { getDashboardSummary, getSetting, setSetting } from '../db.js';
import {
  MS_PER_DAY,
  addDaysToIsoDate,
  formatBerichtsheftStatus,
  formatFullDateDE,
  formatShortDateDE,
  getBerichtsheftReminderState,
  getISOWeekInfo,
  parseIsoDate,
  pluralizeDE
} from '../date-utils.js';
import {
  APPRENTICESHIP_END_DATE,
  APPRENTICESHIP_START_DATE,
  TURNUS_LABEL,
  getActiveSchoolPlanReminder,
  getCurrentScheduleStatus,
  loadVacations,
  openWochenplanModal,
  removeVacation
} from '../school-schedule.js';
import {
  MAX_SUBDAILY_REPEAT_EVENTS,
  createGoogleCalendarEvent,
  deleteGoogleCalendarEvent,
  getDriveState,
  syncExamDateToGoogleCalendar,
  syncGoogleCalendar,
  updateGoogleCalendarEvent
} from '../google-drive.js';
import {
  loadBirthdays,
  loadSmartCalendarSeries,
  openSmartSeriesModal,
  removeBirthday
} from '../smart-calendar-series.js';
import { loadGedankenState } from './gedanken.js';
import { ICONS, escapeHtml, preserveScrollDuring, showConfirmDialog, showToast } from '../ui.js';

const EXAM_DATES_KEY = 'examDates';
const CALENDAR_CHECKS_KEY = 'calendarEventChecks';
const AUTO_STRIKE_DELAY_MS = 2 * 60 * 60 * 1000; // 2 Stunden nach Ereignisende
const AUTO_STRIKE_REMINDER_WINDOW_MS = 30 * 60 * 1000; // 30 Minuten vor automatischem Durchstreichen

let calViewYear = null;
let calViewMonth = null;
let activeDashboardReminderTimer = null;

function toLocalIsoDate(date) {
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
}

function toLocalTimeHHMM(date) {
  return `${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`;
}

function openNewCalendarEventModal(calendarName, onCreated, initialDateIso = null) {
  const root = document.getElementById('modal-root');
  if (!root) return;
  const previouslyFocused = document.activeElement;
  const now = new Date();
  const todayIso = initialDateIso || toLocalIsoDate(now);

  const UNIT_LABELS = {
    minutes: ['Minute', 'Minuten'],
    hours: ['Stunde', 'Stunden'],
    days: ['Tag', 'Tage'],
    weeks: ['Woche', 'Wochen'],
    months: ['Monat', 'Monate'],
    years: ['Jahr', 'Jahre']
  };

  const backdrop = document.createElement('div');
  backdrop.className = 'modal-backdrop';
  backdrop.innerHTML = `
    <form class="modal-dialog modal-dialog--calendar-event" role="dialog" aria-modal="true" aria-labelledby="cal-ev-title">
      <div class="preview-modal__header">
        <div>
          <h2 id="cal-ev-title" class="modal-dialog__title">Neuer Termin</h2>
          <p class="preview-modal__subtitle">Google Kalender · ${escapeHtml(calendarName || 'Hauptkalender')}</p>
        </div>
        <button type="button" class="btn btn--ghost btn--sm" data-calev-close>Schließen</button>
      </div>

      <div class="cal-event-fields">
        <div class="form-field">
          <label class="form-label" for="cal-ev-summary">Titel</label>
          <input
            type="text"
            id="cal-ev-summary"
            class="form-control"
            required
            autocomplete="off"
          >
        </div>

        <label class="cal-event-allday">
          <input type="checkbox" id="cal-ev-allday" checked>
          <span>Ganztägig</span>
        </label>

        <div class="cal-event-datetime-grid">
          <div class="form-field">
            <label class="form-label" for="cal-ev-date">Startdatum</label>
            <input type="date" id="cal-ev-date" class="form-control" required value="${todayIso}">
          </div>
          <div class="form-field" id="cal-ev-start-wrap" hidden>
            <label class="form-label" for="cal-ev-start">Start-Uhrzeit</label>
            <input type="time" id="cal-ev-start" class="form-control" value="09:00">
          </div>
          <div class="form-field">
            <label class="form-label" for="cal-ev-end-date">Enddatum</label>
            <input type="date" id="cal-ev-end-date" class="form-control" required value="${todayIso}">
          </div>
          <div class="form-field" id="cal-ev-end-wrap" hidden>
            <label class="form-label" for="cal-ev-end">End-Uhrzeit</label>
            <input type="time" id="cal-ev-end" class="form-control" value="10:00">
          </div>
        </div>

        <div class="cal-repeat-section">
          <label class="cal-event-allday cal-event-allday--compact">
            <input type="checkbox" id="cal-ev-repeat-enabled">
            <span>Termin wiederholen</span>
          </label>

          <div class="cal-repeat-box" id="cal-repeat-box" hidden>
            <div class="cal-repeat-row">
              <div class="form-field">
                <label class="form-label" for="cal-ev-repeat-interval">Alle</label>
                <input
                  type="number"
                  id="cal-ev-repeat-interval"
                  class="form-control form-control--sm"
                  min="1"
                  max="999"
                  value="1"
                >
              </div>
              <div class="form-field">
                <label class="form-label" for="cal-ev-repeat-unit">Einheit</label>
                <select id="cal-ev-repeat-unit" class="form-control form-control--sm">
                  <option value="minutes">Minuten</option>
                  <option value="hours">Stunden</option>
                  <option value="days">Tage</option>
                  <option value="weeks" selected>Wochen</option>
                  <option value="months">Monate</option>
                  <option value="years">Jahre</option>
                </select>
              </div>
            </div>

            <div class="cal-repeat-until-row">
              <div class="form-field">
                <label class="form-label" for="cal-ev-until-date">Wiederholung endet am (Datum)</label>
                <input type="date" id="cal-ev-until-date" class="form-control form-control--sm">
              </div>
              <div class="form-field" id="cal-ev-until-time-wrap" hidden>
                <label class="form-label" for="cal-ev-until-time">End-Uhrzeit</label>
                <input type="time" id="cal-ev-until-time" class="form-control form-control--sm" value="18:00">
              </div>
            </div>

            <p class="cal-repeat-preview" id="cal-repeat-preview"></p>
          </div>
        </div>

        <div class="form-field">
          <label class="form-label" for="cal-ev-location">Ort (optional)</label>
          <input
            type="text"
            id="cal-ev-location"
            class="form-control"
            autocomplete="off"
          >
        </div>

        <div class="form-field">
          <label class="form-label" for="cal-ev-desc">Beschreibung (optional)</label>
          <textarea
            id="cal-ev-desc"
            class="form-control"
            rows="2"
          ></textarea>
        </div>
      </div>

      <div class="modal-dialog__actions">
        <button type="button" class="btn btn--ghost btn--sm" data-calev-close>Abbrechen</button>
        <button type="submit" class="btn btn--primary" id="btn-save-cal-event">
          ${ICONS.calendar}
          <span>In Google Kalender speichern</span>
        </button>
      </div>
    </form>
  `;

  root.innerHTML = '';
  root.appendChild(backdrop);

  const form = backdrop.querySelector('form');
  const summaryInput = backdrop.querySelector('#cal-ev-summary');
  const dateInput = backdrop.querySelector('#cal-ev-date');
  const endDateInput = backdrop.querySelector('#cal-ev-end-date');
  const allDayCb = backdrop.querySelector('#cal-ev-allday');
  const startWrap = backdrop.querySelector('#cal-ev-start-wrap');
  const endWrap = backdrop.querySelector('#cal-ev-end-wrap');
  const startInput = backdrop.querySelector('#cal-ev-start');
  const endInput = backdrop.querySelector('#cal-ev-end');
  const repeatCb = backdrop.querySelector('#cal-ev-repeat-enabled');
  const repeatBox = backdrop.querySelector('#cal-repeat-box');
  const repeatIntervalInput = backdrop.querySelector('#cal-ev-repeat-interval');
  const repeatUnitSelect = backdrop.querySelector('#cal-ev-repeat-unit');
  const untilDateInput = backdrop.querySelector('#cal-ev-until-date');
  const untilTimeWrap = backdrop.querySelector('#cal-ev-until-time-wrap');
  const untilTimeInput = backdrop.querySelector('#cal-ev-until-time');
  const repeatPreviewEl = backdrop.querySelector('#cal-repeat-preview');
  const locationInput = backdrop.querySelector('#cal-ev-location');
  const descInput = backdrop.querySelector('#cal-ev-desc');
  const saveBtn = backdrop.querySelector('#btn-save-cal-event');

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

  const syncRepeatAndTimeUI = () => {
    const repeatOn = repeatCb.checked;
    const unit = repeatUnitSelect.value;
    const isSubDaily = repeatOn && (unit === 'minutes' || unit === 'hours');

    if (isSubDaily && allDayCb.checked) {
      allDayCb.checked = false;
    }
    allDayCb.disabled = isSubDaily;

    const showTimes = !allDayCb.checked;
    startWrap.hidden = !showTimes;
    endWrap.hidden = !showTimes;
    repeatBox.hidden = !repeatOn;
    untilTimeWrap.hidden = !repeatOn || !showTimes;

    if (isSubDaily && !untilDateInput.value && dateInput.value) {
      untilDateInput.value = dateInput.value;
    }

    if (!repeatOn || !repeatPreviewEl) return;

    const interval = Math.max(1, Math.round(Number(repeatIntervalInput.value) || 1));
    const [sing, plur] = UNIT_LABELS[unit] || ['Tag', 'Tage'];
    const unitWord = interval === 1 ? sing : plur;
    const freqText = interval === 1 ? `Jede(n) ${unitWord}` : `Alle ${interval} ${unitWord}`;

    const uDate = untilDateInput.value;
    const uTime = untilTimeInput.value || '23:59';

    if (isSubDaily) {
      if (!uDate) {
        repeatPreviewEl.textContent = `${freqText} – bitte Enddatum & End-Uhrzeit angeben.`;
        return;
      }
      const [sy, sm, sd] = (dateInput.value || todayIso).split('-').map(Number);
      const [sh, smin] = (startInput.value || '09:00').split(':').map(Number);
      const [uy, um, ud] = uDate.split('-').map(Number);
      const [uh, umin] = uTime.split(':').map(Number);
      const startMs = new Date(sy, sm - 1, sd, sh, smin).getTime();
      const untilMs = new Date(uy, um - 1, ud, uh, umin).getTime();
      const stepMs = unit === 'minutes' ? interval * 60_000 : interval * 3_600_000;
      if (untilMs < startMs) {
        repeatPreviewEl.textContent = 'Endzeitpunkt liegt vor dem Starttermin.';
      } else {
        const count = Math.floor((untilMs - startMs) / stepMs) + 1;
        repeatPreviewEl.textContent =
          count > MAX_SUBDAILY_REPEAT_EVENTS
            ? `${count} Termine (max. ${MAX_SUBDAILY_REPEAT_EVENTS} pro Vorgang – bitte Intervall vergrößern).`
            : `${freqText} bis ${formatShortDateDE(uDate)} ${uTime} (${pluralizeDE(count, 'Termin', 'Termine')})`;
      }
    } else if (uDate) {
      repeatPreviewEl.textContent = showTimes
        ? `${freqText} bis ${formatShortDateDE(uDate)} · ${uTime}`
        : `${freqText} bis ${formatShortDateDE(uDate)}`;
    } else {
      repeatPreviewEl.textContent = `${freqText} (ohne Enddatum – fortlaufend)`;
    }
  };

  dateInput.addEventListener('change', () => {
    if (dateInput.value && (!endDateInput.value || endDateInput.value < dateInput.value)) {
      endDateInput.value = dateInput.value;
    }
    endDateInput.min = dateInput.value || '';
    untilDateInput.min = dateInput.value || '';
    syncRepeatAndTimeUI();
  });

  [allDayCb, repeatCb, repeatIntervalInput, repeatUnitSelect, untilDateInput, untilTimeInput, startInput].forEach(
    (el) => {
      if (!el) return;
      el.addEventListener('change', syncRepeatAndTimeUI);
      el.addEventListener('input', syncRepeatAndTimeUI);
    }
  );

  syncRepeatAndTimeUI();

  backdrop.addEventListener('click', (ev) => {
    if (ev.target === backdrop || ev.target.closest('[data-calev-close]')) {
      close();
    }
  });

  form.addEventListener('submit', async (ev) => {
    ev.preventDefault();
    const summary = summaryInput.value.trim();
    const date = dateInput.value.trim();
    const endDate = endDateInput.value.trim() || date;
    if (!summary || !date) return;

    saveBtn.disabled = true;
    const origHtml = saveBtn.innerHTML;
    saveBtn.innerHTML = `${ICONS.calendar}<span>Speichere…</span>`;

    try {
      const result = await createGoogleCalendarEvent({
        summary,
        date,
        endDate,
        allDay: allDayCb.checked,
        startTime: startInput.value,
        endTime: endInput.value,
        location: locationInput.value.trim(),
        description: descInput.value.trim(),
        recurrence: repeatCb.checked
          ? {
              enabled: true,
              interval: Math.max(1, Math.round(Number(repeatIntervalInput.value) || 1)),
              unit: repeatUnitSelect.value,
              untilDate: untilDateInput.value.trim(),
              untilTime: untilTimeInput.value.trim()
            }
          : null
      });
      close();
      const countMsg =
        result?.count > 1
          ? `${result.count} Termine „${summary}“ in Google Kalender eingetragen.`
          : `Termin „${summary}“ in Google Kalender eingetragen.`;
      showToast(countMsg, { tone: 'success' });
      if (onCreated) await onCreated();
    } catch (err) {
      console.error('[Calendar] Termin erstellen fehlgeschlagen:', err);
      showToast(err?.message || 'Termin konnte nicht erstellt werden.', {
        tone: 'danger',
        duration: 6000
      });
      saveBtn.disabled = false;
      saveBtn.innerHTML = origHtml;
    }
  });

  requestAnimationFrame(() => {
    backdrop.classList.add('is-visible');
    if (summaryInput) summaryInput.focus({ preventScroll: true });
  });
}

function extractEditFieldsFromEvent(ev, fallbackIsoDate) {
  const fallback = fallbackIsoDate || toLocalIsoDate(new Date());
  if (ev?.allDay) {
    const startDate = String(ev.start || '').slice(0, 10) || fallback;
    const rawEnd = String(ev.end || '').slice(0, 10);
    let endDate = startDate;
    if (rawEnd) {
      const inclusive = addDaysToIsoDate(rawEnd, -1);
      if (inclusive && inclusive >= startDate) {
        endDate = inclusive;
      }
    }
    return {
      allDay: true,
      date: startDate,
      endDate,
      startTime: '09:00',
      endTime: '10:00'
    };
  }

  const startMs = Date.parse(ev?.start || '');
  const endMs = Date.parse(ev?.end || '');
  const startDt = Number.isFinite(startMs) ? new Date(startMs) : null;
  const endDt = Number.isFinite(endMs) ? new Date(endMs) : null;
  const date = startDt ? toLocalIsoDate(startDt) : fallback;
  const endDate = endDt ? toLocalIsoDate(endDt) : date;
  return {
    allDay: false,
    date,
    endDate: endDate >= date ? endDate : date,
    startTime: startDt ? toLocalTimeHHMM(startDt) : '09:00',
    endTime: endDt ? toLocalTimeHHMM(endDt) : '10:00'
  };
}

function openEditCalendarEventModal({ event, isoDate, calendarName, onSaved, onDeleted }) {
  const root = document.getElementById('modal-root');
  if (!root || !event) return;
  const previouslyFocused = document.activeElement;
  const fields = extractEditFieldsFromEvent(event, isoDate);
  const isRecurringInstance = Boolean(event.recurringEventId);

  const backdrop = document.createElement('div');
  backdrop.className = 'modal-backdrop';
  backdrop.innerHTML = `
    <form class="modal-dialog modal-dialog--calendar-event" role="dialog" aria-modal="true" aria-labelledby="cal-edit-ev-title">
      <div class="preview-modal__header">
        <div>
          <h2 id="cal-edit-ev-title" class="modal-dialog__title">Termin bearbeiten</h2>
          <p class="preview-modal__subtitle">Google Kalender · ${escapeHtml(calendarName || 'Hauptkalender')}</p>
        </div>
        <button type="button" class="btn btn--ghost btn--sm" data-caledit-close>Schließen</button>
      </div>

      ${
        isRecurringInstance
          ? `<p class="cal-edit-series-hint">Regelmäßiger Termin · Änderungen oder Löschen gelten nur für diesen Tag (${escapeHtml(formatShortDateDE(fields.date))}).</p>`
          : ''
      }

      <div class="cal-event-fields">
        <div class="form-field">
          <label class="form-label" for="cal-edit-summary">Titel</label>
          <input
            type="text"
            id="cal-edit-summary"
            class="form-control"
            required
            autocomplete="off"
            value="${escapeHtml(event.summary || '')}"
          >
        </div>

        <label class="cal-event-allday">
          <input type="checkbox" id="cal-edit-allday" ${fields.allDay ? 'checked' : ''}>
          <span>Ganztägig</span>
        </label>

        <div class="cal-event-datetime-grid">
          <div class="form-field">
            <label class="form-label" for="cal-edit-date">Startdatum</label>
            <input type="date" id="cal-edit-date" class="form-control" required value="${escapeHtml(fields.date)}">
          </div>
          <div class="form-field" id="cal-edit-start-wrap" ${fields.allDay ? 'hidden' : ''}>
            <label class="form-label" for="cal-edit-start">Start-Uhrzeit</label>
            <input type="time" id="cal-edit-start" class="form-control" value="${escapeHtml(fields.startTime)}">
          </div>
          <div class="form-field">
            <label class="form-label" for="cal-edit-end-date">Enddatum</label>
            <input type="date" id="cal-edit-end-date" class="form-control" required value="${escapeHtml(fields.endDate)}" min="${escapeHtml(fields.date)}">
          </div>
          <div class="form-field" id="cal-edit-end-wrap" ${fields.allDay ? 'hidden' : ''}>
            <label class="form-label" for="cal-edit-end">End-Uhrzeit</label>
            <input type="time" id="cal-edit-end" class="form-control" value="${escapeHtml(fields.endTime)}">
          </div>
        </div>

        <div class="form-field">
          <label class="form-label" for="cal-edit-location">Ort (optional)</label>
          <input
            type="text"
            id="cal-edit-location"
            class="form-control"
            autocomplete="off"
            value="${escapeHtml(event.location || '')}"
          >
        </div>

        <div class="form-field">
          <label class="form-label" for="cal-edit-desc">Beschreibung / Notiz (optional)</label>
          <textarea
            id="cal-edit-desc"
            class="form-control"
            rows="2"
          >${escapeHtml(event.description || '')}</textarea>
        </div>
      </div>

      <div class="modal-dialog__actions modal-dialog__actions--split">
        <button type="button" class="btn btn--danger btn--sm" id="btn-caledit-delete">
          ${ICONS.papierkorb}
          <span>Löschen</span>
        </button>
        <div class="modal-dialog__actions-right">
          <button type="button" class="btn btn--ghost btn--sm" data-caledit-close>Abbrechen</button>
          <button type="submit" class="btn btn--primary" id="btn-caledit-save">
            ${ICONS.calendar}
            <span>Speichern</span>
          </button>
        </div>
      </div>
    </form>
  `;

  root.innerHTML = '';
  root.appendChild(backdrop);

  const form = backdrop.querySelector('form');
  const summaryInput = backdrop.querySelector('#cal-edit-summary');
  const allDayCb = backdrop.querySelector('#cal-edit-allday');
  const dateInput = backdrop.querySelector('#cal-edit-date');
  const endDateInput = backdrop.querySelector('#cal-edit-end-date');
  const startWrap = backdrop.querySelector('#cal-edit-start-wrap');
  const endWrap = backdrop.querySelector('#cal-edit-end-wrap');
  const startInput = backdrop.querySelector('#cal-edit-start');
  const endInput = backdrop.querySelector('#cal-edit-end');
  const locationInput = backdrop.querySelector('#cal-edit-location');
  const descInput = backdrop.querySelector('#cal-edit-desc');
  const saveBtn = backdrop.querySelector('#btn-caledit-save');
  const deleteBtn = backdrop.querySelector('#btn-caledit-delete');

  const close = ({ restoreFocus = true } = {}) => {
    document.removeEventListener('keydown', onKeyDown);
    backdrop.classList.remove('is-visible');
    window.setTimeout(() => {
      if (backdrop.parentNode === root) root.innerHTML = '';
      if (restoreFocus && previouslyFocused && typeof previouslyFocused.focus === 'function') {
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

  const syncTimeVisibility = () => {
    const showTimes = !allDayCb.checked;
    startWrap.hidden = !showTimes;
    endWrap.hidden = !showTimes;
  };
  allDayCb.addEventListener('change', syncTimeVisibility);

  dateInput.addEventListener('change', () => {
    if (dateInput.value && (!endDateInput.value || endDateInput.value < dateInput.value)) {
      endDateInput.value = dateInput.value;
    }
    endDateInput.min = dateInput.value || '';
  });

  backdrop.addEventListener('click', (ev) => {
    if (ev.target === backdrop || ev.target.closest('[data-caledit-close]')) {
      close();
    }
  });

  deleteBtn.addEventListener('click', async () => {
    const confirmed = await showConfirmDialog({
      title: 'Termin löschen?',
      message: isRecurringInstance
        ? `Möchtest du „${event.summary}“ am ${formatShortDateDE(fields.date)} wirklich aus dem Google Kalender löschen? Nur dieser einzelne Termin wird entfernt.`
        : `Möchtest du „${event.summary}“ wirklich aus dem Google Kalender löschen?`,
      confirmText: 'Löschen',
      destructive: true
    });
    if (!confirmed) {
      openEditCalendarEventModal({ event, isoDate, calendarName, onSaved, onDeleted });
      return;
    }

    const res = await deleteGoogleCalendarEvent(event.id, null, { interactive: true });
    if (res.ok) {
      showToast(`Termin „${event.summary}“ gelöscht.`, { tone: 'success' });
      if (onDeleted) await onDeleted();
    } else {
      showToast(res.error || 'Termin konnte nicht gelöscht werden.', { tone: 'danger', duration: 5500 });
    }
  });

  form.addEventListener('submit', async (ev) => {
    ev.preventDefault();
    const summary = summaryInput.value.trim();
    const date = dateInput.value.trim();
    const endDate = endDateInput.value.trim() || date;
    if (!summary || !date) return;

    saveBtn.disabled = true;
    deleteBtn.disabled = true;
    const origHtml = saveBtn.innerHTML;
    saveBtn.innerHTML = `${ICONS.calendar}<span>Speichere…</span>`;

    try {
      await updateGoogleCalendarEvent(event.id, {
        summary,
        date,
        endDate,
        allDay: allDayCb.checked,
        startTime: startInput.value,
        endTime: endInput.value,
        location: locationInput.value.trim(),
        description: descInput.value.trim()
      });
      close({ restoreFocus: false });
      showToast(`Termin „${summary}“ aktualisiert.`, { tone: 'success' });
      if (onSaved) await onSaved();
    } catch (err) {
      console.error('[Calendar] Termin bearbeiten fehlgeschlagen:', err);
      showToast(err?.message || 'Termin konnte nicht gespeichert werden.', {
        tone: 'danger',
        duration: 6000
      });
      saveBtn.disabled = false;
      deleteBtn.disabled = false;
      saveBtn.innerHTML = origHtml;
    }
  });

  requestAnimationFrame(() => {
    backdrop.classList.add('is-visible');
    if (summaryInput) summaryInput.focus({ preventScroll: true });
  });
}

function openExamDatesModal(currentDates, onSaved) {
  const root = document.getElementById('modal-root');
  if (!root) return;
  const previouslyFocused = document.activeElement;

  const backdrop = document.createElement('div');
  backdrop.className = 'modal-backdrop';
  backdrop.innerHTML = `
    <form class="modal-dialog" role="dialog" aria-modal="true" aria-labelledby="exam-modal-title">
      <h2 id="exam-modal-title" class="modal-dialog__title">Prüfungstermine (AP1 &amp; AP2)</h2>
      <p class="modal-dialog__message">
        Trage deine IHK-Prüfungstermine ein – sie erscheinen als Countdown auf der Startseite und werden automatisch in deinen Google Kalender übernommen.
      </p>
      <div class="exam-modal-fields">
        <div class="form-field">
          <label class="form-label" for="input-exam-ap1">Abschlussprüfung Teil 1 (AP1)</label>
          <input type="date" id="input-exam-ap1" class="form-control" value="${escapeHtml(currentDates?.ap1 || '')}">
        </div>
        <div class="form-field">
          <label class="form-label" for="input-exam-ap2">Abschlussprüfung Teil 2 (AP2)</label>
          <input type="date" id="input-exam-ap2" class="form-control" value="${escapeHtml(currentDates?.ap2 || '')}">
        </div>
      </div>
      <div class="modal-dialog__actions">
        <button type="button" class="btn btn--ghost btn--sm" data-exam-close>Abbrechen</button>
        <button type="submit" class="btn btn--primary" id="btn-exam-save">Speichern</button>
      </div>
    </form>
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

  backdrop.addEventListener('click', (ev) => {
    if (ev.target === backdrop || ev.target.closest('[data-exam-close]')) {
      close();
    }
  });

  const form = backdrop.querySelector('form');
  const saveBtn = backdrop.querySelector('#btn-exam-save');
  form.addEventListener('submit', async (ev) => {
    ev.preventDefault();
    const ap1 = backdrop.querySelector('#input-exam-ap1')?.value || '';
    const ap2 = backdrop.querySelector('#input-exam-ap2')?.value || '';

    if (saveBtn) {
      saveBtn.disabled = true;
      saveBtn.textContent = 'Speichere…';
    }

    const nextDates = {
      ap1,
      ap2,
      ap1EventId: currentDates?.ap1EventId || null,
      ap1CalendarId: currentDates?.ap1CalendarId || null,
      ap2EventId: currentDates?.ap2EventId || null,
      ap2CalendarId: currentDates?.ap2CalendarId || null
    };
    await setSetting(EXAM_DATES_KEY, nextDates);

    let syncedToCal = false;
    const ds = getDriveState();
    if (ds.connected && navigator.onLine) {
      const [res1, res2] = await Promise.all([
        syncExamDateToGoogleCalendar(
          {
            examKey: 'ap1',
            title: 'IHK Abschlussprüfung Teil 1 (AP1)',
            date: ap1,
            googleCalendarEventId: nextDates.ap1EventId,
            googleCalendarId: nextDates.ap1CalendarId
          },
          { interactive: true }
        ),
        syncExamDateToGoogleCalendar(
          {
            examKey: 'ap2',
            title: 'IHK Abschlussprüfung Teil 2 (AP2)',
            date: ap2,
            googleCalendarEventId: nextDates.ap2EventId,
            googleCalendarId: nextDates.ap2CalendarId
          },
          { interactive: true }
        )
      ]);

      if (res1.ok) {
        nextDates.ap1EventId = res1.eventId || null;
        nextDates.ap1CalendarId = res1.calendarId || null;
        if (!res1.skipped) syncedToCal = true;
      }
      if (res2.ok) {
        nextDates.ap2EventId = res2.eventId || null;
        nextDates.ap2CalendarId = res2.calendarId || null;
        if (!res2.skipped) syncedToCal = true;
      }
      await setSetting(EXAM_DATES_KEY, nextDates);
    }

    close();
    showToast(
      syncedToCal
        ? 'Prüfungstermine gespeichert & im Google Kalender übernommen.'
        : 'Prüfungstermine gespeichert.',
      { tone: 'success' }
    );
    if (onSaved) await onSaved();
  });

  requestAnimationFrame(() => backdrop.classList.add('is-visible'));
}

function buildApprenticeshipProgressHtml(now, examDates) {
  const todayIso = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
  const startMs = parseIsoDate(APPRENTICESHIP_START_DATE)?.getTime() || 0;
  const endMs = parseIsoDate(APPRENTICESHIP_END_DATE)?.getTime() || 0;
  const todayMs = parseIsoDate(todayIso)?.getTime() || Date.now();

  const totalDays = Math.max(1, Math.round((endMs - startMs) / MS_PER_DAY));
  const elapsedDays = Math.max(0, Math.min(totalDays, Math.round((todayMs - startMs) / MS_PER_DAY)));
  const remainingDays = Math.max(0, totalDays - elapsedDays);
  const pct = Math.max(0, Math.min(100, (elapsedDays / totalDays) * 100));
  const pctLabel = pct.toFixed(1).replace('.', ',');

  const formatCountdown = (label, isoDate) => {
    if (!isoDate) return '';
    const targetMs = parseIsoDate(isoDate)?.getTime();
    if (!targetMs) return '';
    const diff = Math.round((targetMs - todayMs) / MS_PER_DAY);
    let badgeText;
    if (diff > 0) badgeText = `in ${pluralizeDE(diff, 'Tag', 'Tagen')}`;
    else if (diff === 0) badgeText = 'Heute';
    else badgeText = 'abgeschlossen';
    return `
      <span class="exam-pill ${diff >= 0 && diff <= 30 ? 'exam-pill--soon' : ''}">
        <strong>${escapeHtml(label)}:</strong> ${escapeHtml(formatShortDateDE(isoDate))} · ${escapeHtml(badgeText)}
      </span>
    `;
  };

  const examPillsHtml = [
    formatCountdown('AP1', examDates?.ap1),
    formatCountdown('AP2', examDates?.ap2)
  ]
    .filter(Boolean)
    .join('');

  return `
    <section class="card progress-card" aria-label="Ausbildungsfortschritt">
      <div class="progress-card__top">
        <div>
          <span class="progress-card__title">Ausbildungsfortschritt</span>
          <span class="progress-card__dates">
            ${escapeHtml(formatShortDateDE(APPRENTICESHIP_START_DATE))} – ${escapeHtml(formatShortDateDE(APPRENTICESHIP_END_DATE))}
          </span>
        </div>
        <div class="progress-card__right">
          <span class="progress-card__pct">${pctLabel} %</span>
          <button type="button" class="btn btn--ghost btn--sm" id="btn-edit-exam-dates">
            ${examPillsHtml ? 'AP1 / AP2' : '+ AP1 / AP2'}
          </button>
        </div>
      </div>
      <div class="progress-bar" role="progressbar" aria-valuenow="${Math.round(pct)}" aria-valuemin="0" aria-valuemax="100">
        <div class="progress-bar__fill" style="width: ${pct.toFixed(2)}%"></div>
      </div>
      <div class="progress-card__meta">
        <span>${pluralizeDE(elapsedDays, 'Tag', 'Tage')} absolviert · noch ${pluralizeDE(remainingDays, 'Tag', 'Tage')}</span>
        ${examPillsHtml ? `<div class="exam-pills">${examPillsHtml}</div>` : ''}
      </div>
    </section>
  `;
}

/**
 * Formatiert Start-/Endzeit eines Google-Kalender-Termins lesbar auf Deutsch.
 */
function formatCalendarEventWhen(ev) {
  if (!ev || !ev.start) return '';

  if (ev.allDay) {
    const startDate = parseIsoDate(ev.start);
    if (!startDate) return ev.start;

    const fmtDay = (utcDate) =>
      new Intl.DateTimeFormat('de-DE', {
        weekday: 'short',
        day: '2-digit',
        month: '2-digit',
        year: 'numeric',
        timeZone: 'UTC'
      }).format(utcDate);

    // Google Calendar setzt bei ganztägigen Terminen das Enddatum exklusiv (+1 Tag)
    const endDate = parseIsoDate(ev.end);
    if (endDate) {
      const inclusiveEnd = new Date(endDate.getTime() - 24 * 60 * 60 * 1000);
      if (inclusiveEnd.getTime() > startDate.getTime()) {
        return `${formatShortDateDE(ev.start)} – ${fmtDay(inclusiveEnd)}`;
      }
    }
    return `${fmtDay(startDate)} · Ganztägig`;
  }

  const startMs = Date.parse(ev.start);
  if (!Number.isFinite(startMs)) return ev.start;
  const startDt = new Date(startMs);
  const datePart = new Intl.DateTimeFormat('de-DE', {
    weekday: 'short',
    day: '2-digit',
    month: '2-digit',
    year: 'numeric'
  }).format(startDt);

  const timeFmt = new Intl.DateTimeFormat('de-DE', {
    hour: '2-digit',
    minute: '2-digit'
  });

  const endMs = Date.parse(ev.end);
  if (Number.isFinite(endMs) && endMs > startMs) {
    return `${datePart} · ${timeFmt.format(startDt)} – ${timeFmt.format(new Date(endMs))}`;
  }
  return `${datePart} · ${timeFmt.format(startDt)}`;
}

function indexCalendarEventsByDate(events) {
  const map = new Map();
  const pushDay = (iso, ev) => {
    if (!iso) return;
    if (!map.has(iso)) map.set(iso, []);
    map.get(iso).push(ev);
  };

  for (const ev of Array.isArray(events) ? events : []) {
    if (!ev || !ev.start) continue;
    if (ev.allDay) {
      const startDt = parseIsoDate(ev.start);
      if (!startDt) continue;
      const endDt = parseIsoDate(ev.end);
      // Google Calendar: Enddatum bei ganztägigen Terminen ist exklusiv (+1 Tag)
      const lastMs =
        endDt && endDt.getTime() > startDt.getTime()
          ? endDt.getTime() - MS_PER_DAY
          : startDt.getTime();
      let curMs = startDt.getTime();
      let guard = 0;
      while (curMs <= lastMs && guard < 62) {
        const d = new Date(curMs);
        const iso = `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}-${String(d.getUTCDate()).padStart(2, '0')}`;
        pushDay(iso, ev);
        curMs += MS_PER_DAY;
        guard += 1;
      }
    } else {
      const startMs = Date.parse(ev.start);
      if (!Number.isFinite(startMs)) continue;
      const startLocal = new Date(startMs);
      pushDay(toLocalIsoDate(startLocal), ev);
    }
  }

  return map;
}

function formatCalendarEventTimeOnly(ev) {
  if (!ev || !ev.start) return '';
  if (ev.allDay) return 'Ganztägig';
  const startMs = Date.parse(ev.start);
  if (!Number.isFinite(startMs)) return '';
  const timeFmt = new Intl.DateTimeFormat('de-DE', {
    hour: '2-digit',
    minute: '2-digit'
  });
  const endMs = Date.parse(ev.end);
  if (Number.isFinite(endMs) && endMs > startMs) {
    return `${timeFmt.format(new Date(startMs))} – ${timeFmt.format(new Date(endMs))} Uhr`;
  }
  return `${timeFmt.format(new Date(startMs))} Uhr`;
}

function formatCalendarDayHeading(isoDate) {
  const dt = parseIsoDate(isoDate);
  if (!dt) return isoDate;
  return new Intl.DateTimeFormat('de-DE', {
    weekday: 'long',
    day: '2-digit',
    month: '2-digit',
    year: 'numeric',
    timeZone: 'UTC'
  }).format(dt);
}

function indexVacationsByDate(vacations) {
  const map = new Map();
  for (const vac of Array.isArray(vacations) ? vacations : []) {
    if (!vac?.startDate || !vac?.endDate || vac.endDate < vac.startDate) continue;
    let cur = vac.startDate;
    let guard = 0;
    while (cur <= vac.endDate && guard < 120) {
      map.set(cur, vac);
      cur = addDaysToIsoDate(cur, 1);
      guard += 1;
    }
  }
  return map;
}

function isVacationCalendarEvent(ev) {
  return Boolean(ev && ev.allDay && /^urlaub\b/i.test(String(ev.summary || '').trim()));
}

function isRecurringCalendarEvent(ev, smartSeriesList = []) {
  if (!ev) return false;
  if (ev.recurringEventId || ev.fisiSeriesId) return true;
  if (typeof ev.id === 'string' && /_\d{8}(T\d{6}Z)?$/.test(ev.id)) return true;
  const sum = String(ev.summary || '').trim().toLowerCase();
  if (sum && Array.isArray(smartSeriesList)) {
    return smartSeriesList.some(
      (s) => s && s.enabled && String(s.summary || '').trim().toLowerCase() === sum
    );
  }
  return false;
}

function makeCalendarCheckKey(isoDate, ev) {
  return `${isoDate}::${ev?.id || ev?.summary || ''}`;
}

function getCalendarEventEndMs(ev, isoDate) {
  if (!ev) return null;
  if (!ev.allDay) {
    const endMs = Date.parse(ev.end || '');
    if (Number.isFinite(endMs)) return endMs;
    const startMs = Date.parse(ev.start || '');
    return Number.isFinite(startMs) ? startMs : null;
  }
  const [y, m, d] = String(isoDate || '').split('-').map(Number);
  if (!y || !m || !d) return null;
  return new Date(y, m - 1, d, 23, 59, 59, 999).getTime();
}

function getCalendarEventCheckState(ev, isoDate, checksMap, nowMs = Date.now()) {
  const key = makeCalendarCheckKey(isoDate, ev);
  const entry = checksMap && typeof checksMap === 'object' ? checksMap[key] || null : null;
  const endMs = getCalendarEventEndMs(ev, isoDate);
  const autoStrikeAtMs = endMs !== null ? endMs + AUTO_STRIKE_DELAY_MS : null;
  const reminderStartMs =
    autoStrikeAtMs !== null ? autoStrikeAtMs - AUTO_STRIKE_REMINDER_WINDOW_MS : null;

  let done = false;
  let isAuto = false;
  if (entry?.manual) {
    done = Boolean(entry.done);
  } else if (entry?.autoDismissed) {
    done = false;
  } else if (autoStrikeAtMs !== null && nowMs >= autoStrikeAtMs) {
    done = true;
    isAuto = true;
  }

  const needsReminder = Boolean(
    !done &&
      !entry?.manual &&
      !entry?.autoDismissed &&
      !ev?.isVacation &&
      !isVacationCalendarEvent(ev) &&
      reminderStartMs !== null &&
      autoStrikeAtMs !== null &&
      nowMs >= reminderStartMs &&
      nowMs < autoStrikeAtMs
  );

  const minutesLeft =
    needsReminder && autoStrikeAtMs !== null
      ? Math.max(1, Math.ceil((autoStrikeAtMs - nowMs) / 60_000))
      : 0;

  return { key, done, isAuto, needsReminder, minutesLeft };
}

function indexBirthdaysByMonthDay(birthdays) {
  const map = new Map();
  for (const b of Array.isArray(birthdays) ? birthdays : []) {
    if (!b?.monthDay) continue;
    if (!map.has(b.monthDay)) map.set(b.monthDay, []);
    map.get(b.monthDay).push(b);
  }
  return map;
}

function buildDayEventsWithVacation(isoDate, eventsByDate, vacationByDate, birthdaysByMonthDay = new Map()) {
  const vac = vacationByDate.get(isoDate) || null;
  const raw = (eventsByDate.get(isoDate) || []).map((ev) => {
    if (vac && isVacationCalendarEvent(ev)) {
      return { ...ev, isVacation: true, localVacationId: ev.fisiVacationId || vac.id };
    }
    return ev;
  });
  if (vac) {
    const alreadyInCal = raw.some((ev) => isVacationCalendarEvent(ev));
    if (!alreadyInCal) {
      raw.unshift({
        id: `local_vac_${vac.id}`,
        summary: vac.note ? `Urlaub · ${vac.note}` : 'Urlaub',
        allDay: true,
        start: vac.startDate,
        end: addDaysToIsoDate(vac.endDate, 1),
        location: '',
        description: '',
        htmlLink: null,
        isVacation: true,
        isLocalOnly: true,
        localVacationId: vac.id
      });
    }
  }

  const mmdd = String(isoDate || '').slice(5, 10);
  const yearNum = Number(String(isoDate || '').slice(0, 4));
  const dayBirthdays = birthdaysByMonthDay.get(mmdd) || [];
  for (const b of dayBirthdays) {
    const ageSuffix =
      b.birthYear && Number.isFinite(yearNum) && yearNum > b.birthYear
        ? ` (${yearNum - b.birthYear})`
        : '';
    raw.unshift({
      id: `local_bday_${b.id}`,
      summary: `Geburtstag: ${b.name}${ageSuffix}`,
      allDay: true,
      start: isoDate,
      end: addDaysToIsoDate(isoDate, 1),
      location: '',
      description: '',
      htmlLink: null,
      isBirthday: true,
      isLocalOnly: true,
      birthdayId: b.id
    });
  }
  return raw;
}

function openCalendarDayModal({
  isoDate,
  dayEvents,
  driveState,
  calendarChecks,
  onToggleCheck,
  onAddEvent,
  onEditEvent,
  onDeleteEvent,
  onOpenWochenplan,
  onOpenSmartSeries
}) {
  const root = document.getElementById('modal-root');
  if (!root) return;
  const previouslyFocused = document.activeElement;
  const nowMs = Date.now();

  const list = Array.isArray(dayEvents) ? dayEvents : [];
  const allDayEvents = list
    .filter((ev) => ev && ev.allDay)
    .sort((a, b) => String(a.summary || '').localeCompare(String(b.summary || ''), 'de'));

  const timedEvents = list
    .filter((ev) => ev && !ev.allDay)
    .sort((a, b) => {
      const aMs = Date.parse(a.start) || 0;
      const bMs = Date.parse(b.start) || 0;
      if (aMs !== bMs) return aMs - bMs;
      return String(a.summary || '').localeCompare(String(b.summary || ''), 'de');
    });

  const eventRegistry = new Map();
  let nextRegIdx = 0;
  const registerEv = (ev) => {
    const key = String(nextRegIdx++);
    eventRegistry.set(key, ev);
    return key;
  };

  const timeFmt = new Intl.DateTimeFormat('de-DE', { hour: '2-digit', minute: '2-digit' });
  const getTimeParts = (ev) => {
    const startMs = Date.parse(ev.start);
    const endMs = Date.parse(ev.end);
    const startText = Number.isFinite(startMs) ? timeFmt.format(new Date(startMs)) : '';
    const endText = Number.isFinite(endMs) && endMs > startMs ? timeFmt.format(new Date(endMs)) : '';
    return { startText, endText };
  };

  const renderEventActions = (ev, regKey) => {
    const isManagedVac = Boolean(ev.localVacationId || ev.fisiVacationId);
    const isBirthday = Boolean(ev.isBirthday && ev.birthdayId);
    const canModify = isManagedVac || isBirthday || (driveState.connected && !ev.isLocalOnly);
    const editTitle = isManagedVac
      ? 'Im Wochenplan verwalten'
      : isBirthday
        ? 'Geburtstage verwalten'
        : 'Termin bearbeiten';
    const deleteTitle = isManagedVac
      ? 'Urlaub löschen'
      : isBirthday
        ? 'Geburtstag entfernen'
        : 'Termin löschen';

    return `
      <div class="cal-event-row__actions">
        ${
          canModify
            ? `
              <button
                type="button"
                class="cal-event-action-btn"
                data-cal-ev-edit="${regKey}"
                title="${escapeHtml(editTitle)}"
                aria-label="${escapeHtml(editTitle)}"
              >
                ${ICONS.edit}
              </button>
              <button
                type="button"
                class="cal-event-action-btn cal-event-action-btn--danger"
                data-cal-ev-delete="${regKey}"
                title="${escapeHtml(deleteTitle)}"
                aria-label="${escapeHtml(deleteTitle)}"
              >
                ${ICONS.papierkorb}
              </button>
            `
            : ''
        }
        ${
          ev.htmlLink
            ? `
              <a
                href="${escapeHtml(ev.htmlLink)}"
                target="_blank"
                rel="noopener noreferrer"
                class="cal-event-action-btn"
                title="In Google Kalender öffnen"
                aria-label="In Google Kalender öffnen"
              >
                ${ICONS.externalLink}
              </a>
            `
            : ''
        }
      </div>
    `;
  };

  const allDayHtml =
    allDayEvents.length > 0
      ? `
        <div class="cal-day-modal__section">
          <div class="cal-day-modal__section-label">Ganztägig</div>
          <ul class="cal-allday-list">
            ${allDayEvents
              .map((ev) => {
                const regKey = registerEv(ev);
                const isVacEv = Boolean(ev.isVacation || isVacationCalendarEvent(ev));
                const isBdayEv = Boolean(ev.isBirthday);
                const isManagedVac = Boolean(ev.localVacationId || ev.fisiVacationId);
                const canClickEdit = isManagedVac || isBdayEv || (driveState.connected && !ev.isLocalOnly);
                const checkState = getCalendarEventCheckState(ev, isoDate, calendarChecks, nowMs);
                return `
                  <li class="cal-allday-item ${isVacEv ? 'cal-allday-item--vacation' : ''} ${isBdayEv ? 'cal-allday-item--birthday' : ''} cal-allday-item--interactive ${checkState.done ? 'is-checked' : ''}" data-cal-row="${regKey}">
                    <input
                      type="checkbox"
                      class="hw-checkbox cal-event-check"
                      data-cal-ev-check="${regKey}"
                      aria-label="${escapeHtml(ev.summary)} abhaken"
                      ${checkState.done ? 'checked' : ''}
                    >
                    <button
                      type="button"
                      class="cal-allday-item__trigger"
                      ${canClickEdit ? `data-cal-ev-edit="${regKey}"` : 'disabled'}
                    >
                      <span class="cal-allday-item__dot ${isVacEv ? 'cal-allday-item__dot--vacation' : isBdayEv ? 'cal-allday-item__dot--birthday' : ''}" aria-hidden="true"></span>
                      <div class="cal-allday-item__main">
                        <span class="cal-allday-item__title">${escapeHtml(ev.summary)}</span>
                        ${ev.location ? `<span class="cal-allday-item__loc">${escapeHtml(ev.location)}</span>` : ''}
                      </div>
                    </button>
                    ${renderEventActions(ev, regKey)}
                  </li>
                `;
              })
              .join('')}
          </ul>
        </div>
      `
      : '';

  const timedHtml =
    timedEvents.length > 0
      ? `
        <div class="cal-day-modal__section">
          <div class="cal-day-modal__section-label">Nach Uhrzeit</div>
          <ul class="cal-timeline-list">
            ${timedEvents
              .map((ev) => {
                const regKey = registerEv(ev);
                const { startText, endText } = getTimeParts(ev);
                const canClickEdit = driveState.connected && !ev.isLocalOnly;
                const checkState = getCalendarEventCheckState(ev, isoDate, calendarChecks, nowMs);
                return `
                  <li class="cal-timeline-item cal-timeline-item--interactive ${checkState.done ? 'is-checked' : ''}" data-cal-row="${regKey}">
                    <input
                      type="checkbox"
                      class="hw-checkbox cal-event-check"
                      data-cal-ev-check="${regKey}"
                      aria-label="${escapeHtml(ev.summary)} abhaken"
                      ${checkState.done ? 'checked' : ''}
                    >
                    <button
                      type="button"
                      class="cal-timeline-item__trigger"
                      ${canClickEdit ? `data-cal-ev-edit="${regKey}"` : 'disabled'}
                    >
                      <div class="cal-timeline-item__time">
                        <span class="cal-timeline-item__start">${escapeHtml(startText || '–')}</span>
                        ${endText ? `<span class="cal-timeline-item__end">${escapeHtml(endText)}</span>` : ''}
                      </div>
                      <span class="cal-timeline-item__bar" aria-hidden="true"></span>
                      <div class="cal-timeline-item__main">
                        <span class="cal-timeline-item__title">${escapeHtml(ev.summary)}</span>
                        ${ev.location ? `<span class="cal-timeline-item__loc">${escapeHtml(ev.location)}</span>` : ''}
                      </div>
                    </button>
                    ${renderEventActions(ev, regKey)}
                  </li>
                `;
              })
              .join('')}
          </ul>
        </div>
      `
      : '';

  const emptyHtml =
    list.length === 0
      ? `
        <p class="cal-day-modal__empty">
          ${
            driveState.connected
              ? 'Für diesen Tag sind noch keine Termine eingetragen.'
              : 'Verbinde Google Kalender in den Einstellungen, um Termine anzuzeigen.'
          }
        </p>
      `
      : '';

  const backdrop = document.createElement('div');
  backdrop.className = 'modal-backdrop';
  backdrop.innerHTML = `
    <div class="modal-dialog modal-dialog--cal-day" role="dialog" aria-modal="true" aria-labelledby="cal-day-modal-title">
      <div class="preview-modal__header">
        <div class="preview-modal__meta">
          <h2 id="cal-day-modal-title" class="modal-dialog__title">${escapeHtml(formatCalendarDayHeading(isoDate))}</h2>
          <p class="preview-modal__subtitle">
            ${list.length > 0 ? pluralizeDE(list.length, 'Ereignis', 'Ereignisse') : 'Keine Ereignisse'}
          </p>
        </div>
      </div>

      <div class="cal-day-modal__body">
        ${allDayHtml}
        ${allDayHtml && timedHtml ? '<div class="cal-day-modal__divider" role="separator"></div>' : ''}
        ${timedHtml}
        ${emptyHtml}
      </div>

      <div class="modal-dialog__actions">
        <button type="button" class="btn btn--ghost btn--sm" data-calday-close>Schließen</button>
        ${
          driveState.connected
            ? `
              <button type="button" class="btn btn--primary btn--sm" id="btn-calday-add">
                ${ICONS.plus}
                <span>Termin eintragen</span>
              </button>
            `
            : ''
        }
      </div>
    </div>
  `;

  root.innerHTML = '';
  root.appendChild(backdrop);

  const close = ({ restoreFocus = true } = {}) => {
    document.removeEventListener('keydown', onKeyDown);
    backdrop.classList.remove('is-visible');
    window.setTimeout(() => {
      if (backdrop.parentNode === root) root.innerHTML = '';
      if (restoreFocus && previouslyFocused && typeof previouslyFocused.focus === 'function') {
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

  backdrop.addEventListener('change', async (ev) => {
    const checkInput = ev.target.closest('[data-cal-ev-check]');
    if (!checkInput) return;
    const regKey = checkInput.dataset.calEvCheck;
    const targetEv = eventRegistry.get(regKey);
    if (!targetEv) return;
    const rowEl = backdrop.querySelector(`[data-cal-row="${regKey}"]`);
    if (rowEl) rowEl.classList.toggle('is-checked', checkInput.checked);
    if (typeof onToggleCheck === 'function') {
      await onToggleCheck(targetEv, isoDate, checkInput.checked);
    }
  });

  backdrop.addEventListener('click', (ev) => {
    if (ev.target === backdrop || ev.target.closest('[data-calday-close]')) {
      close();
      return;
    }

    const editBtn = ev.target.closest('[data-cal-ev-edit]');
    if (editBtn) {
      const targetEv = eventRegistry.get(editBtn.dataset.calEvEdit);
      if (!targetEv) return;
      const isManagedVac = Boolean(targetEv.localVacationId || targetEv.fisiVacationId);
      const isBday = Boolean(targetEv.isBirthday);
      close({ restoreFocus: false });
      window.setTimeout(() => {
        if (isManagedVac) {
          if (typeof onOpenWochenplan === 'function') onOpenWochenplan();
        } else if (isBday) {
          if (typeof onOpenSmartSeries === 'function') onOpenSmartSeries();
        } else if (typeof onEditEvent === 'function') {
          onEditEvent(targetEv, isoDate);
        }
      }, 170);
      return;
    }

    const delBtn = ev.target.closest('[data-cal-ev-delete]');
    if (delBtn) {
      const targetEv = eventRegistry.get(delBtn.dataset.calEvDelete);
      if (!targetEv) return;
      close({ restoreFocus: false });
      window.setTimeout(() => {
        if (typeof onDeleteEvent === 'function') onDeleteEvent(targetEv, isoDate);
      }, 170);
      return;
    }

    if (ev.target.closest('#btn-calday-add')) {
      close({ restoreFocus: false });
      window.setTimeout(() => {
        if (typeof onAddEvent === 'function') onAddEvent(isoDate);
      }, 170);
    }
  });

  requestAnimationFrame(() => backdrop.classList.add('is-visible'));
}

function buildMonthlyCalendarHtml({
  year,
  month,
  todayIso,
  eventsByDate,
  vacationByDate,
  birthdaysByMonthDay,
  smartSeriesList,
  driveState
}) {
  const monthLabel = new Intl.DateTimeFormat('de-DE', {
    month: 'long',
    year: 'numeric'
  }).format(new Date(year, month, 1));

  const todayYear = Number(todayIso.slice(0, 4));
  const todayMonth = Number(todayIso.slice(5, 7)) - 1;
  const isCurrentMonth = year === todayYear && month === todayMonth;

  const firstOfMonth = new Date(year, month, 1);
  const firstWeekdayMon0 = (firstOfMonth.getDay() + 6) % 7; // Mo=0 .. So=6
  const daysInMonth = new Date(year, month + 1, 0).getDate();
  const totalCells = Math.ceil((firstWeekdayMon0 + daysInMonth) / 7) * 7;

  const cellsHtml = [];
  for (let idx = 0; idx < totalCells; idx += 1) {
    const cellDate = new Date(year, month, 1 - firstWeekdayMon0 + idx);
    const iso = toLocalIsoDate(cellDate);
    const colIdx = idx % 7;
    const isOutside = cellDate.getMonth() !== month;
    const isToday = iso === todayIso;
    const vac = vacationByDate.get(iso) || null;
    const dayBirthdays = birthdaysByMonthDay?.get(iso.slice(5, 10)) || [];

    // Nur nicht-regelmäßige Nicht-Urlaub-Termine als blauen Punkt/Zähler anzeigen
    const rawDayEvents = eventsByDate.get(iso) || [];
    const dotEvents = rawDayEvents.filter(
      (ev) => !isVacationCalendarEvent(ev) && !isRecurringCalendarEvent(ev, smartSeriesList)
    );
    const count = dotEvents.length;

    const indicatorParts = [];
    if (dayBirthdays.length > 0) {
      const bTitle = dayBirthdays.map((b) => `Geburtstag: ${b.name}`).join(', ');
      indicatorParts.push(
        `<span class="cal-day__dot cal-day__dot--birthday" title="${escapeHtml(bTitle)}"></span>`
      );
    }
    if (count === 1) {
      indicatorParts.push('<span class="cal-day__dot" title="1 Termin"></span>');
    } else if (count >= 2) {
      const pingLevel = count >= 8 ? 8 : count >= 5 ? 5 : count >= 3 ? 3 : 0;
      const pingAttr = pingLevel ? ` data-ping-level="${pingLevel}"` : '';
      indicatorParts.push(
        `<span class="cal-day__badge"${pingAttr} title="${count} Termine">${count}</span>`
      );
    }
    const indicatorHtml =
      indicatorParts.length > 0
        ? `<span class="cal-day__indicator">${indicatorParts.join('')}</span>`
        : '<span class="cal-day__indicator" aria-hidden="true"></span>';

    let vacLineHtml = '';
    if (vac) {
      const prevIso = toLocalIsoDate(new Date(year, month, 1 - firstWeekdayMon0 + idx - 1));
      const nextIso = toLocalIsoDate(new Date(year, month, 1 - firstWeekdayMon0 + idx + 1));
      const connLeft = colIdx > 0 && vacationByDate.has(prevIso);
      const connRight = colIdx < 6 && vacationByDate.has(nextIso);
      const vacLabel = vac.note ? `Urlaub · ${vac.note}` : 'Urlaub';
      vacLineHtml = `<span class="cal-day__vac-line ${connLeft ? 'is-left' : ''} ${connRight ? 'is-right' : ''}" title="${escapeHtml(vacLabel)}" aria-hidden="true"></span>`;
    }

    const totalForAria = count + dayBirthdays.length + (vac ? 1 : 0);
    cellsHtml.push(`
      <button
        type="button"
        class="cal-day ${isOutside ? 'is-outside' : ''} ${isToday ? 'is-today' : ''} ${vac ? 'is-vacation' : ''} ${count > 0 || dayBirthdays.length > 0 ? 'has-events' : ''}"
        data-cal-day="${iso}"
        aria-label="${escapeHtml(formatShortDateDE(iso))}${vac ? ' · Urlaub' : ''}${dayBirthdays.length > 0 ? ' · Geburtstag' : ''}${totalForAria > 0 ? ` (${pluralizeDE(totalForAria, 'Ereignis', 'Ereignisse')})` : ''}"
      >
        <span class="cal-day__glow" aria-hidden="true"></span>
        <span class="cal-day__num">${cellDate.getDate()}</span>
        ${indicatorHtml}
        ${vacLineHtml}
      </button>
    `);
  }

  const detailHtml = !driveState.connected
    ? `
      <div class="calendar-connect-hint cal-day-panel">
        <p class="calendar-connect-hint__text">
          Verbinde deinen Google Kalender in den Einstellungen, damit deine Termine als Punkte im Kalender erscheinen.
        </p>
        <button type="button" class="btn btn--secondary btn--sm" data-navigate="einstellungen">
          ${ICONS.calendar}
          <span>In Einstellungen verbinden</span>
        </button>
      </div>
    `
    : '';

  return `
    ${
      driveState.connected && driveState.calendarError && eventsByDate.size === 0
        ? `<div class="drive-error-box" role="alert" style="margin-bottom:0.85rem;">${escapeHtml(driveState.calendarError)}</div>`
        : ''
    }
    <div class="cal-month-nav">
      <button type="button" class="btn btn--ghost btn--sm cal-month-nav__btn" id="btn-cal-prev-month" aria-label="Vorheriger Monat">
        ${ICONS.arrowLeft}
      </button>
      <div class="cal-month-nav__center">
        <span class="cal-month-nav__label">${escapeHtml(monthLabel)}</span>
        ${
          !isCurrentMonth
            ? '<button type="button" class="btn btn--ghost btn--sm cal-month-today-btn" id="btn-cal-today">Heute</button>'
            : ''
        }
      </div>
      <button type="button" class="btn btn--ghost btn--sm cal-month-nav__btn" id="btn-cal-next-month" aria-label="Nächster Monat">
        ${ICONS.arrowRight}
      </button>
    </div>

    <div class="cal-weekdays" aria-hidden="true">
      <span>Mo</span><span>Di</span><span>Mi</span><span>Do</span><span>Fr</span><span>Sa</span><span>So</span>
    </div>

    <div class="cal-month-grid" role="grid" aria-label="${escapeHtml(monthLabel)}">
      ${cellsHtml.join('')}
    </div>

    ${detailHtml}
  `;
}

/**
 * Rendert die Startseite in den übergebenen Container.
 * @param {HTMLElement} container
 * @param {{ navigate: (route: string) => void, now?: Date }} context
 */
export async function renderDashboardView(container, context) {
  if (activeDashboardReminderTimer !== null) {
    window.clearInterval(activeDashboardReminderTimer);
    activeDashboardReminderTimer = null;
  }

  const now = context.now instanceof Date ? context.now : new Date();
  const weekInfo = getISOWeekInfo(now);
  const [summary, vacations, examDates, smartSeriesList, birthdays, gedankenState, storedCalChecks] =
    await Promise.all([
      getDashboardSummary(weekInfo.weekKey),
      loadVacations(),
      getSetting(EXAM_DATES_KEY, { ap1: '', ap2: '' }),
      loadSmartCalendarSeries(),
      loadBirthdays(),
      loadGedankenState(),
      getSetting(CALENDAR_CHECKS_KEY, {})
    ]);
  if (typeof context.isActive === 'function' && !context.isActive()) {
    return;
  }
  let calendarChecks =
    storedCalChecks && typeof storedCalChecks === 'object' ? { ...storedCalChecks } : {};

  const berichtsheftStatus = formatBerichtsheftStatus(summary.currentWeekEntry, weekInfo.label);
  const reminder = getBerichtsheftReminderState(summary.currentWeekEntry, now);
  const scheduleStatus = getCurrentScheduleStatus(now, vacations);
  const schoolPlanReminder = getActiveSchoolPlanReminder(now);
  const driveState = getDriveState();
  const uFiles = summary.unterlagenDetails?.files ?? summary.counts.unterlagen;
  const uNotes = summary.unterlagenDetails?.notes ?? 0;
  const unterlagenStatusText =
    uNotes > 0
      ? `${pluralizeDE(uFiles, 'Datei', 'Dateien')} · ${pluralizeDE(uNotes, 'Notiz', 'Notizen')}`
      : pluralizeDE(uFiles, 'Datei', 'Dateien');

  const aFiles = summary.anleitungenDetails?.files ?? 0;
  const aNotes = summary.anleitungenDetails?.notes ?? 0;
  let anleitungenStatusText = pluralizeDE(aNotes, 'Anleitung', 'Anleitungen');
  if (aFiles > 0 && aNotes > 0) {
    anleitungenStatusText = `${pluralizeDE(aNotes, 'Anleitung', 'Anleitungen')} · ${pluralizeDE(aFiles, 'Datei', 'Dateien')}`;
  } else if (aFiles > 0) {
    anleitungenStatusText = pluralizeDE(aFiles, 'Datei', 'Dateien');
  }

  const eLinks = summary.excelDetails?.links ?? 0;
  const sharedStatusText = pluralizeDE(eLinks, 'Datei', 'Dateien');

  const gedankenOpenCount = gedankenState.checklist.filter((it) => !it.done).length;
  const gedankenHasText = Boolean(gedankenState.text.trim());
  let gedankenStatusText = 'Leer';
  let gedankenStatusTone = 'muted';
  if (gedankenOpenCount > 0) {
    gedankenStatusText = `${gedankenOpenCount} offen`;
    gedankenStatusTone = 'accent';
  } else if (gedankenHasText) {
    gedankenStatusText = 'Notiz gespeichert';
    gedankenStatusTone = 'accent';
  }

  const hwDetails = summary.hausaufgabenDetails || {
    open: 0,
    completed: 0,
    overdue: 0,
    dueSoon: 0,
    nextDue: null,
    total: 0
  };
  let hwStatusText = 'Keine offenen Aufgaben';
  let hwStatusTone = 'muted';
  if (hwDetails.overdue > 0) {
    hwStatusText = `${hwDetails.overdue} überfällig · ${hwDetails.open} offen`;
    hwStatusTone = 'warning';
  } else if (hwDetails.open > 0) {
    hwStatusText = pluralizeDE(hwDetails.open, 'offene Aufgabe', 'offene Aufgaben');
    hwStatusTone = hwDetails.dueSoon > 0 ? 'warning' : 'accent';
  } else if (hwDetails.completed > 0) {
    hwStatusText = `Alles erledigt (${hwDetails.completed})`;
    hwStatusTone = 'success';
  }

  const tiles = [
    {
      route: 'berichtsheft',
      title: 'Berichtsheft',
      description: 'Wochenberichte schreiben und verwalten.',
      icon: ICONS.berichtsheft,
      statusText: berichtsheftStatus.text,
      statusTone: berichtsheftStatus.tone
    },
    {
      route: 'unterlagen',
      title: 'Unterrichtsunterlagen',
      description: 'Skripte, PDFs, Mitschriften und Fotos ablegen.',
      icon: ICONS.unterlagen,
      statusText: unterlagenStatusText,
      statusTone: uFiles + uNotes > 0 ? 'accent' : 'muted'
    },
    {
      route: 'hausaufgaben',
      title: 'Hausaufgaben',
      description: 'Aufgaben, Deadlines und Checklisten im Blick.',
      icon: ICONS.homework,
      statusText: hwStatusText,
      statusTone: hwStatusTone
    },
    {
      route: 'anleitungen',
      title: 'Anleitungen',
      description: 'Abläufe und Dateien aus dem Betrieb.',
      icon: ICONS.guide,
      statusText: anleitungenStatusText,
      statusTone: aFiles + aNotes > 0 ? 'accent' : 'muted'
    },
    {
      route: 'geteilte-dateien',
      title: 'Geteilte Dateien',
      description: 'Geteilte Dateien und Links mit Live-Vorschau.',
      icon: ICONS.sharedFiles,
      statusText: sharedStatusText,
      statusTone: eLinks > 0 ? 'accent' : 'muted'
    },
    {
      route: 'glossar',
      title: 'Glossar',
      description: 'Fremdwörter und Abkürzungen sammeln.',
      icon: ICONS.fremdwoerter,
      statusText: pluralizeDE(summary.counts.fremdwoerter, 'Begriff', 'Begriffe'),
      statusTone: summary.counts.fremdwoerter > 0 ? 'accent' : 'muted'
    },
    {
      route: 'gedanken',
      title: 'Gedanken',
      description: 'Freie Notizen und schnelle Checklisten.',
      icon: ICONS.thoughts,
      statusText: gedankenStatusText,
      statusTone: gedankenStatusTone
    }
  ];

  const hwUrgentTotal = hwDetails.overdue + hwDetails.dueSoon;
  const hwBannerHtml =
    hwUrgentTotal > 0
      ? `
        <section class="reminder-banner" role="region" aria-label="Hausaufgaben-Erinnerung">
          <div class="reminder-banner__content">
            <span class="reminder-banner__icon">${ICONS.homework}</span>
            <h2 class="reminder-banner__title">
              ${
                hwDetails.overdue > 0
                  ? `${pluralizeDE(hwDetails.overdue, 'Hausaufgabe ist überfällig', 'Hausaufgaben sind überfällig')}`
                  : `${pluralizeDE(hwDetails.dueSoon, 'Hausaufgabe ist bald fällig', 'Hausaufgaben sind bald fällig')}`
              }
            </h2>
          </div>
          <button type="button" class="btn btn--secondary btn--sm dashboard-banner-btn" data-navigate="hausaufgaben">
            Zu Hausaufgaben
          </button>
        </section>
      `
      : '';

  const reminderHtml = reminder.show
    ? `
      <section class="reminder-banner" role="region" aria-label="Berichtsheft-Erinnerung">
        <div class="reminder-banner__content">
          <span class="reminder-banner__icon">${ICONS.bell}</span>
          <h2 class="reminder-banner__title">
            Berichtsheft für ${escapeHtml(reminder.weekInfo.label)} noch offen
          </h2>
        </div>
        <button type="button" class="btn btn--secondary btn--sm dashboard-banner-btn" data-navigate="berichtsheft">
          Zum Berichtsheft
        </button>
      </section>
    `
    : '';

  const trashInfoText =
    summary.trashCount > 0
      ? `${pluralizeDE(summary.trashCount, 'Eintrag', 'Einträge')} im Papierkorb`
      : 'Papierkorb ist leer';

  const nextBlockText = scheduleStatus.nextBlock
    ? `Nächster Block: KW ${scheduleStatus.nextBlock.week} ab ${formatShortDateDE(scheduleStatus.nextBlock.schoolDates[0] || scheduleStatus.nextBlock.startDate)}${
        scheduleStatus.daysUntilNext !== null
          ? ` (in ${pluralizeDE(scheduleStatus.daysUntilNext, 'Tag', 'Tagen')})`
          : ''
      }`
    : 'Alle Blöcke 2026/2027 abgeschlossen';

  const scheduleStripClass = scheduleStatus.isFullVacationWeek
    ? 'schedule-strip--vacation'
    : scheduleStatus.isSchoolWeek
      ? 'schedule-strip--school'
      : '';

  const scheduleTitleText = scheduleStatus.isFullVacationWeek
    ? `Diese Woche: Urlaub (${weekInfo.label})`
    : scheduleStatus.isSchoolWeek
      ? `Diese Woche: Berufsschule (${weekInfo.label})`
      : `Diese Woche: Betrieb (${weekInfo.label})`;

  const scheduleBannerHtml = `
    <section class="schedule-strip ${scheduleStripClass}" aria-label="Wochenplan-Status">
      <div class="schedule-strip__info">
        <span class="schedule-strip__icon">${ICONS.calendar}</span>
        <div class="schedule-strip__text">
          <div class="schedule-strip__title-row">
            <span class="schedule-strip__title">${escapeHtml(scheduleTitleText)}</span>
          </div>
        </div>
      </div>
      <button type="button" class="btn btn--secondary btn--sm dashboard-banner-btn" id="btn-dashboard-blockplan">
        ${ICONS.calendar}
        <span>Wochenplan</span>
      </button>
    </section>
  `;

  const schoolPlanReminderHtml = schoolPlanReminder
    ? `
      <section class="reminder-banner" role="region" aria-label="Wochenplan-Erinnerung">
        <div class="reminder-banner__content">
          <span class="reminder-banner__icon">${ICONS.bell}</span>
          <div>
            <h2 class="reminder-banner__title">
              Neuen Wochenplan für ${escapeHtml(schoolPlanReminder.schoolYear)} einpflegen
            </h2>
            <p class="reminder-banner__text">
              Die Sommerferien enden am ${escapeHtml(formatShortDateDE(schoolPlanReminder.summerBreakEnd))}
              (Schulbeginn: ${escapeHtml(formatShortDateDE(schoolPlanReminder.schoolStart))}).
              Lade den neuen OSZ-IMT-Plan herunter, damit wir ihn gemeinsam einbauen – danach passen sich auch regelmäßige Termine wie dein Team-Meeting von selbst an.
            </p>
          </div>
        </div>
        <button type="button" class="btn btn--secondary btn--sm dashboard-banner-btn" data-open-plan-reminder>
          ${ICONS.calendar}
          <span>Wochenplan</span>
        </button>
      </section>
    `
    : '';

  const todayIso = toLocalIsoDate(now);
  const yesterdayIso = addDaysToIsoDate(todayIso, -1);
  if (calViewYear === null || calViewMonth === null) {
    calViewYear = now.getFullYear();
    calViewMonth = now.getMonth();
  }
  const eventsByDate = indexCalendarEventsByDate(driveState.calendarEvents);
  const vacationByDate = indexVacationsByDate(vacations);
  const birthdaysByMonthDay = indexBirthdaysByMonthDay(birthdays);

  // 30-Minuten-Vorab-Reminder vor automatischem Durchstreichen (2 Std. nach Ereignisende)
  const computePendingReminderSignature = (checkNowMs) => {
    const out = [];
    for (const checkDateIso of [yesterdayIso, todayIso]) {
      const dayEvs = eventsByDate.get(checkDateIso) || [];
      for (const ev of dayEvs) {
        const checkState = getCalendarEventCheckState(ev, checkDateIso, calendarChecks, checkNowMs);
        if (checkState.needsReminder) {
          out.push({ ev, isoDate: checkDateIso, ...checkState });
        }
      }
    }
    return out;
  };
  const pendingAutoCheckReminders = computePendingReminderSignature(now.getTime());
  const initialReminderSig = pendingAutoCheckReminders
    .map((r) => `${r.key}:${r.minutesLeft}`)
    .join('|');

  const calAutoStrikeBannersHtml = pendingAutoCheckReminders
    .map(
      (rem) => `
        <section class="reminder-banner" role="region" aria-label="Termin-Erinnerung">
          <div class="reminder-banner__content">
            <span class="reminder-banner__icon">${ICONS.calendar}</span>
            <div>
              <h2 class="reminder-banner__title">
                „${escapeHtml(rem.ev.summary)}“ schon erledigt?
              </h2>
              <p class="reminder-banner__text">
                Wird in ${pluralizeDE(rem.minutesLeft, 'Minute', 'Minuten')} automatisch durchgestrichen – möchtest du das jetzt schon abhaken?
              </p>
            </div>
          </div>
          <div class="cal-reminder-actions">
            <button
              type="button"
              class="btn btn--ghost btn--sm"
              data-cal-rem-dismiss="${escapeHtml(rem.key)}"
            >
              Noch offen
            </button>
            <button
              type="button"
              class="btn btn--secondary btn--sm dashboard-banner-btn"
              data-cal-rem-done="${escapeHtml(rem.key)}"
            >
              Durchstreichen
            </button>
          </div>
        </section>
      `
    )
    .join('');

  const calendarBodyHtml = buildMonthlyCalendarHtml({
    year: calViewYear,
    month: calViewMonth,
    todayIso,
    eventsByDate,
    vacationByDate,
    birthdaysByMonthDay,
    smartSeriesList,
    driveState
  });

  const importantDatesHtml = `
    <section class="card dashboard-dates-card" aria-labelledby="dashboard-dates-title">
      <div class="dashboard-dates-card__header">
        <div>
          <h2 id="dashboard-dates-title" class="card__title">Kalender</h2>
          <p class="card__desc">
            ${
              driveState.connected
                ? `Google Kalender · ${escapeHtml(driveState.calendarName || 'Hauptkalender')}`
                : 'Google Kalender (nicht verbunden)'
            }
          </p>
        </div>
        <div class="dashboard-dates-card__actions">
          <button type="button" class="btn btn--secondary btn--sm" id="btn-dashboard-smart-series">
            ${ICONS.calendar}
            <span>Regelmäßig</span>
          </button>
          ${
            driveState.connected
              ? `
                <button type="button" class="btn btn--primary btn--sm" id="btn-dashboard-add-calendar-event">
                  ${ICONS.plus}
                  <span>Termin</span>
                </button>
                <button type="button" class="btn btn--secondary btn--sm" id="btn-dashboard-refresh-calendar">
                  ${ICONS.refresh}
                  <span>Aktualisieren</span>
                </button>
              `
              : ''
          }
        </div>
      </div>
      <div id="dashboard-calendar-body">
        ${calendarBodyHtml}
      </div>
    </section>
  `;

  container.innerHTML = `
    <section class="view-header">
      <div>
        <p class="view-header__eyebrow">${escapeHtml(weekInfo.label)} · ${escapeHtml(formatFullDateDE(now))}</p>
        <h1 class="view-header__title">Startseite</h1>
        <p class="view-header__subtitle">Dein lokaler Arbeitsbereich für die FISI-Ausbildung.</p>
      </div>
    </section>

    ${scheduleBannerHtml}
    ${calAutoStrikeBannersHtml}
    ${schoolPlanReminderHtml}
    ${hwBannerHtml}
    ${reminderHtml}

    <section class="dashboard-grid" aria-label="Hauptbereiche">
      ${tiles
        .map(
          (tile) => `
          <button type="button" class="tile-card" data-navigate="${tile.route}">
            <div class="tile-card__top">
              <span class="tile-card__icon">${tile.icon}</span>
              <span class="tile-card__arrow">${ICONS.arrowRight}</span>
            </div>
            <div class="tile-card__body">
              <h2 class="tile-card__title">${escapeHtml(tile.title)}</h2>
              <p class="tile-card__desc">${escapeHtml(tile.description)}</p>
            </div>
            <span class="tile-card__status tile-card__status--${tile.statusTone}">
              <span class="tile-card__status-dot" aria-hidden="true"></span>
              <span>${escapeHtml(tile.statusText)}</span>
            </span>
          </button>
        `
        )
        .join('')}
    </section>

    ${buildApprenticeshipProgressHtml(now, examDates)}

    ${importantDatesHtml}
  `;

  container.querySelectorAll('[data-navigate]').forEach((el) => {
    el.addEventListener('click', () => {
      const targetRoute = el.dataset.navigate;
      if (targetRoute) {
        context.navigate(targetRoute);
      }
    });
  });

  const refreshDashboardKeepingScroll = () => {
    if (typeof context.isActive === 'function' && !context.isActive()) return Promise.resolve();
    return preserveScrollDuring(container, () => renderDashboardView(container, context));
  };

  const saveCalendarCheckEntry = async (checkKey, entryPatch) => {
    calendarChecks = {
      ...calendarChecks,
      [checkKey]: {
        ...(calendarChecks[checkKey] || {}),
        ...entryPatch,
        updatedAt: new Date().toISOString()
      }
    };
    await setSetting(CALENDAR_CHECKS_KEY, calendarChecks);
  };

  container.querySelectorAll('[data-cal-rem-done]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const key = btn.dataset.calRemDone;
      if (!key) return;
      await saveCalendarCheckEntry(key, { done: true, manual: true, autoDismissed: false });
      showToast('Als erledigt durchgestrichen.', { tone: 'success' });
      await refreshDashboardKeepingScroll();
    });
  });

  container.querySelectorAll('[data-cal-rem-dismiss]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const key = btn.dataset.calRemDismiss;
      if (!key) return;
      await saveCalendarCheckEntry(key, { done: false, manual: false, autoDismissed: true });
      showToast('Bleibt offen (wird nicht automatisch durchgestrichen).', { tone: 'info' });
      await refreshDashboardKeepingScroll();
    });
  });

  // Minütlicher Check NUR solange die Startseite wirklich aktiv ist – rendert nur bei Änderung der Reminder
  const stopReminderTick = () => {
    if (activeDashboardReminderTimer !== null) {
      window.clearInterval(activeDashboardReminderTimer);
      activeDashboardReminderTimer = null;
    }
  };
  stopReminderTick();
  activeDashboardReminderTimer = window.setInterval(() => {
    if (
      (typeof context.isActive === 'function' && !context.isActive()) ||
      !container.querySelector('#dashboard-calendar-body')
    ) {
      stopReminderTick();
      return;
    }
    const modalOpen = Boolean(document.querySelector('#modal-root .modal-backdrop'));
    if (document.visibilityState !== 'visible' || modalOpen) return;
    const nextReminders = computePendingReminderSignature(Date.now());
    const nextSig = nextReminders.map((r) => `${r.key}:${r.minutesLeft}`).join('|');
    if (nextSig !== initialReminderSig) {
      refreshDashboardKeepingScroll().catch(() => {});
    }
  }, 60_000);
  if (context.registerCleanup) {
    context.registerCleanup(stopReminderTick);
  }

  const openPlan = () => {
    openWochenplanModal({
      navigate: context.navigate,
      onChanged: refreshDashboardKeepingScroll
    });
  };

  const blockplanBtn = container.querySelector('#btn-dashboard-blockplan');
  if (blockplanBtn) {
    blockplanBtn.addEventListener('click', openPlan);
  }

  const reminderPlanBtn = container.querySelector('[data-open-plan-reminder]');
  if (reminderPlanBtn) {
    reminderPlanBtn.addEventListener('click', openPlan);
  }

  const editExamBtn = container.querySelector('#btn-edit-exam-dates');
  if (editExamBtn) {
    editExamBtn.addEventListener('click', () => {
      openExamDatesModal(examDates, refreshDashboardKeepingScroll);
    });
  }

  const smartSeriesBtn = container.querySelector('#btn-dashboard-smart-series');
  if (smartSeriesBtn) {
    smartSeriesBtn.addEventListener('click', () => {
      openSmartSeriesModal({
        onChanged: refreshDashboardKeepingScroll
      });
    });
  }

  const addCalEventBtn = container.querySelector('#btn-dashboard-add-calendar-event');
  if (addCalEventBtn) {
    addCalEventBtn.addEventListener('click', () => {
      openNewCalendarEventModal(driveState.calendarName, refreshDashboardKeepingScroll, null);
    });
  }

  const handleDeleteCalendarEvent = async (targetEv, dateIso) => {
    if (targetEv.isBirthday && targetEv.birthdayId) {
      const confirmed = await showConfirmDialog({
        title: 'Geburtstag entfernen?',
        message: `Möchtest du „${targetEv.summary}“ wirklich entfernen?`,
        confirmText: 'Entfernen',
        destructive: true
      });
      if (!confirmed) return;
      await removeBirthday(targetEv.birthdayId);
      showToast('Geburtstag entfernt.', { tone: 'info' });
      await refreshDashboardKeepingScroll();
      return;
    }

    const vacId = targetEv.localVacationId || targetEv.fisiVacationId || null;
    if (vacId) {
      const confirmed = await showConfirmDialog({
        title: 'Urlaub löschen?',
        message: `Möchtest du „${targetEv.summary}“ wirklich aus Wochenplan & Google Kalender entfernen?`,
        confirmText: 'Löschen',
        destructive: true
      });
      if (!confirmed) return;
      await removeVacation(vacId);
      showToast('Urlaub gelöscht.', { tone: 'success' });
      await refreshDashboardKeepingScroll();
      return;
    }

    const isRecurringInstance = Boolean(targetEv.recurringEventId);
    const confirmed = await showConfirmDialog({
      title: 'Termin löschen?',
      message: isRecurringInstance
        ? `Möchtest du „${targetEv.summary}“ am ${formatShortDateDE(dateIso)} wirklich aus dem Google Kalender löschen? Nur dieser einzelne Termin wird entfernt.`
        : `Möchtest du „${targetEv.summary}“ wirklich aus dem Google Kalender löschen?`,
      confirmText: 'Löschen',
      destructive: true
    });
    if (!confirmed) return;

    const res = await deleteGoogleCalendarEvent(targetEv.id, null, { interactive: true });
    if (res.ok) {
      showToast(`Termin „${targetEv.summary}“ gelöscht.`, { tone: 'success' });
      await refreshDashboardKeepingScroll();
    } else {
      showToast(res.error || 'Termin konnte nicht gelöscht werden.', { tone: 'danger', duration: 5500 });
    }
  };

  const calBodyHost = container.querySelector('#dashboard-calendar-body');
  const bindCalendarInteractions = () => {
    if (!calBodyHost) return;

    const rerenderCalendarOnly = () => {
      calBodyHost.innerHTML = buildMonthlyCalendarHtml({
        year: calViewYear,
        month: calViewMonth,
        todayIso,
        eventsByDate,
        vacationByDate,
        birthdaysByMonthDay,
        smartSeriesList,
        driveState
      });
      bindCalendarInteractions();
    };

    const prevBtn = calBodyHost.querySelector('#btn-cal-prev-month');
    if (prevBtn) {
      prevBtn.addEventListener('click', () => {
        calViewMonth -= 1;
        if (calViewMonth < 0) {
          calViewMonth = 11;
          calViewYear -= 1;
        }
        rerenderCalendarOnly();
      });
    }

    const nextBtn = calBodyHost.querySelector('#btn-cal-next-month');
    if (nextBtn) {
      nextBtn.addEventListener('click', () => {
        calViewMonth += 1;
        if (calViewMonth > 11) {
          calViewMonth = 0;
          calViewYear += 1;
        }
        rerenderCalendarOnly();
      });
    }

    const todayBtn = calBodyHost.querySelector('#btn-cal-today');
    if (todayBtn) {
      todayBtn.addEventListener('click', () => {
        calViewYear = now.getFullYear();
        calViewMonth = now.getMonth();
        rerenderCalendarOnly();
      });
    }

    calBodyHost.querySelectorAll('[data-cal-day]').forEach((dayBtn) => {
      dayBtn.addEventListener('click', () => {
        const clickedIso = dayBtn.dataset.calDay;
        if (!clickedIso) return;
        const clickedYear = Number(clickedIso.slice(0, 4));
        const clickedMonth = Number(clickedIso.slice(5, 7)) - 1;
        if (clickedYear !== calViewYear || clickedMonth !== calViewMonth) {
          calViewYear = clickedYear;
          calViewMonth = clickedMonth;
          rerenderCalendarOnly();
        }
        openCalendarDayModal({
          isoDate: clickedIso,
          dayEvents: buildDayEventsWithVacation(
            clickedIso,
            eventsByDate,
            vacationByDate,
            birthdaysByMonthDay
          ),
          driveState,
          calendarChecks,
          onToggleCheck: async (ev, dateIso, checked) => {
            const key = makeCalendarCheckKey(dateIso, ev);
            await saveCalendarCheckEntry(key, {
              done: checked,
              manual: true,
              autoDismissed: !checked
            });
          },
          onAddEvent: (dateIso) =>
            openNewCalendarEventModal(
              driveState.calendarName,
              refreshDashboardKeepingScroll,
              dateIso
            ),
          onEditEvent: (ev, dateIso) =>
            openEditCalendarEventModal({
              event: ev,
              isoDate: dateIso,
              calendarName: driveState.calendarName,
              onSaved: refreshDashboardKeepingScroll,
              onDeleted: refreshDashboardKeepingScroll
            }),
          onDeleteEvent: (ev, dateIso) => handleDeleteCalendarEvent(ev, dateIso),
          onOpenWochenplan: openPlan,
          onOpenSmartSeries: () =>
            openSmartSeriesModal({
              onChanged: refreshDashboardKeepingScroll
            })
        });
      });
    });

    calBodyHost.querySelectorAll('[data-navigate]').forEach((el) => {
      el.addEventListener('click', () => {
        const targetRoute = el.dataset.navigate;
        if (targetRoute) context.navigate(targetRoute);
      });
    });
  };
  bindCalendarInteractions();

  const refreshCalBtn = container.querySelector('#btn-dashboard-refresh-calendar');
  if (refreshCalBtn) {
    refreshCalBtn.addEventListener('click', async () => {
      refreshCalBtn.disabled = true;
      try {
        const res = await syncGoogleCalendar({ interactive: true });
        if (res.ok) {
          showToast('Google Kalender aktualisiert.', { tone: 'success' });
          await refreshDashboardKeepingScroll();
        } else if (res.error) {
          showToast(res.error, { tone: 'danger', duration: 5000 });
        }
      } finally {
        refreshCalBtn.disabled = false;
      }
    });
  }
}
