/**
 * Intelligente wiederkehrende Betriebstermine (Google-Kalender-Serien mit automatischen EXDATE-Ausnahmen):
 * - Standardmäßig eingerichtet: „Team-Meeting“ jeden Montag & Donnerstag um 14:00 Uhr bis 31.08.2029
 * - Überspringt automatisch alle Berliner Feiertage (bis 2029), Berufsschultage und eingetragene Urlaube
 * - Aktualisiert den Google Kalender automatisch, sobald im Wochenplan ein Urlaub eingetragen/gelöscht wird
 *   oder später der neue Berufsschulplan (2027/2028, 2028/2029) eingepflegt wird.
 */

import { getSetting, setSetting } from './db.js';
import { addDaysToIsoDate, formatShortDateDE, parseIsoDate, pluralizeDE } from './date-utils.js';
import {
  APPRENTICESHIP_END_DATE,
  isBerlinPublicHoliday,
  isTurnusCSchoolDay,
  isVacationDate,
  loadVacations,
  saveVacationsList
} from './school-schedule.js';
import {
  deleteGoogleCalendarEvent,
  getDriveState,
  syncVacationEntryToGoogleCalendar,
  upsertRecurringGoogleCalendarEvent
} from './google-drive.js';
import { ICONS, escapeHtml, showToast } from './ui.js';

export const SMART_SERIES_SETTING_KEY = 'smartCalendarSeries';
export const BIRTHDAYS_SETTING_KEY = 'calendarBirthdays';

function normalizeBirthdayEntry(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const name = String(raw.name || '').trim();
  const date = String(raw.date || '').trim(); // YYYY-MM-DD oder MM-DD
  if (!name || !date) return null;
  const mmddMatch = date.match(/^(\d{4})-(\d{2})-(\d{2})$/) || date.match(/^(\d{2})-(\d{2})$/);
  if (!mmddMatch) return null;
  const monthDay = mmddMatch.length === 4 ? `${mmddMatch[2]}-${mmddMatch[3]}` : `${mmddMatch[1]}-${mmddMatch[2]}`;
  const birthYear = mmddMatch.length === 4 ? Number(mmddMatch[1]) : null;
  return {
    id:
      typeof raw.id === 'string' && raw.id
        ? raw.id
        : `bday_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
    name,
    date,
    monthDay,
    birthYear: Number.isFinite(birthYear) && birthYear >= 1900 ? birthYear : null
  };
}

export async function loadBirthdays() {
  const stored = await getSetting(BIRTHDAYS_SETTING_KEY, []);
  if (!Array.isArray(stored)) return [];
  return stored
    .map(normalizeBirthdayEntry)
    .filter(Boolean)
    .sort((a, b) => a.monthDay.localeCompare(b.monthDay) || a.name.localeCompare(b.name, 'de'));
}

export async function addBirthday({ name, date }) {
  const entry = normalizeBirthdayEntry({ name, date });
  if (!entry) return loadBirthdays();
  const current = await loadBirthdays();
  const next = [...current, entry].sort(
    (a, b) => a.monthDay.localeCompare(b.monthDay) || a.name.localeCompare(b.name, 'de')
  );
  await setSetting(BIRTHDAYS_SETTING_KEY, next);
  return next;
}

export async function removeBirthday(id) {
  const current = await loadBirthdays();
  const next = current.filter((b) => b.id !== id);
  await setSetting(BIRTHDAYS_SETTING_KEY, next);
  return next;
}

const WEEKDAY_META = Object.freeze([
  { code: 'MO', label: 'Mo', utcDay: 1 },
  { code: 'TU', label: 'Di', utcDay: 2 },
  { code: 'WE', label: 'Mi', utcDay: 3 },
  { code: 'TH', label: 'Do', utcDay: 4 },
  { code: 'FR', label: 'Fr', utcDay: 5 }
]);

const CODE_TO_UTC_DAY = Object.freeze({ MO: 1, TU: 2, WE: 3, TH: 4, FR: 5 });

export const DEFAULT_SMART_SERIES = Object.freeze([
  {
    id: 'series_team_meeting_mo_do',
    summary: 'Team-Meeting',
    weekdays: ['MO', 'TH'],
    startTime: '14:00',
    endTime: '15:00',
    startDate: '2026-12-07',
    untilDate: APPRENTICESHIP_END_DATE,
    skipHolidays: true,
    skipSchool: true,
    skipVacation: true,
    enabled: true,
    googleCalendarEventId: null,
    googleCalendarId: null,
    lastSyncSignature: null
  }
]);

let activeSyncPromise = null;
let activeVacationsSyncPromise = null;

function getLocalTimeZone() {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || 'Europe/Berlin';
  } catch {
    return 'Europe/Berlin';
  }
}

function formatIsoDateTimeWithOffset(isoDate, hhmm) {
  const [y, m, d] = isoDate.split('-').map(Number);
  const [hh, mm] = hhmm.split(':').map(Number);
  const dt = new Date(y, m - 1, d, hh, mm, 0, 0);
  const offsetMin = -dt.getTimezoneOffset();
  const sign = offsetMin >= 0 ? '+' : '-';
  const abs = Math.abs(offsetMin);
  const oh = String(Math.floor(abs / 60)).padStart(2, '0');
  const om = String(abs % 60).padStart(2, '0');
  return `${isoDate}T${hhmm}:00${sign}${oh}:${om}`;
}

function normalizeSeriesEntry(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const weekdays = Array.isArray(raw.weekdays)
    ? raw.weekdays.filter((c) => Object.prototype.hasOwnProperty.call(CODE_TO_UTC_DAY, c))
    : ['MO', 'TH'];
  return {
    id: typeof raw.id === 'string' && raw.id ? raw.id : `series_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
    summary: String(raw.summary || 'Team-Meeting').trim() || 'Team-Meeting',
    weekdays: weekdays.length > 0 ? weekdays : ['MO', 'TH'],
    startTime: /^\d{2}:\d{2}$/.test(String(raw.startTime || '')) ? raw.startTime : '14:00',
    endTime: /^\d{2}:\d{2}$/.test(String(raw.endTime || '')) ? raw.endTime : '15:00',
    startDate: parseIsoDate(raw.startDate) ? raw.startDate : '2026-12-07',
    untilDate: parseIsoDate(raw.untilDate) ? raw.untilDate : APPRENTICESHIP_END_DATE,
    skipHolidays: raw.skipHolidays !== false,
    skipSchool: raw.skipSchool !== false,
    skipVacation: raw.skipVacation !== false,
    enabled: raw.enabled !== false,
    googleCalendarEventId: raw.googleCalendarEventId || null,
    googleCalendarId: raw.googleCalendarId || null,
    lastSyncSignature: raw.lastSyncSignature || null
  };
}

export async function loadSmartCalendarSeries() {
  const stored = await getSetting(SMART_SERIES_SETTING_KEY, null);
  if (!Array.isArray(stored)) {
    return DEFAULT_SMART_SERIES.map((s) => ({ ...s, weekdays: [...s.weekdays] }));
  }
  return stored.map(normalizeSeriesEntry).filter(Boolean);
}

/**
 * Berechnet Startdatum, RRULE und alle EXDATE-Ausnahmen (Feiertage, Berufsschule, Urlaub) für eine Serie.
 */
export function computeSmartSeriesPlan(series, vacations = []) {
  const targetDays = new Set(series.weekdays.map((c) => CODE_TO_UTC_DAY[c]).filter(Boolean));
  const tz = getLocalTimeZone();

  const isExcluded = (iso) => {
    if (series.skipHolidays && isBerlinPublicHoliday(iso)) return true;
    if (series.skipSchool && isTurnusCSchoolDay(iso)) return true;
    if (series.skipVacation && isVacationDate(iso, vacations)) return true;
    return false;
  };

  let cur = series.startDate;
  const end = series.untilDate >= series.startDate ? series.untilDate : series.startDate;
  let firstValidDate = null;
  const excludedDates = [];
  let totalIncluded = 0;

  let guard = 0;
  while (cur <= end && guard < 1600) {
    const dt = parseIsoDate(cur);
    if (dt && targetDays.has(dt.getUTCDay())) {
      if (isExcluded(cur)) {
        if (firstValidDate) {
          excludedDates.push(cur);
        }
      } else {
        if (!firstValidDate) firstValidDate = cur;
        totalIncluded += 1;
      }
    }
    cur = addDaysToIsoDate(cur, 1);
    guard += 1;
  }

  if (!firstValidDate) {
    return { firstValidDate: null, excludedDates, totalIncluded: 0, eventBody: null, signature: 'empty' };
  }

  const timeCompact = `${series.startTime.replace(':', '')}00`;
  const untilCompact = `${end.replace(/-/g, '')}T235959Z`;
  const recurrence = [`RRULE:FREQ=WEEKLY;BYDAY=${series.weekdays.join(',')};UNTIL=${untilCompact}`];

  // Eine einzelne kanonische EXDATE-Zeile pro Ausnahmedatum (Google Calendar API v3 RFC-5545-konform)
  for (const iso of excludedDates) {
    recurrence.push(`EXDATE;TZID=${tz}:${iso.replace(/-/g, '')}T${timeCompact}`);
  }

  const skipLabels = [];
  if (series.skipHolidays) skipLabels.push('Feiertage');
  if (series.skipSchool) skipLabels.push('Berufsschule');
  if (series.skipVacation) skipLabels.push('Urlaub');

  const eventBody = {
    summary: series.summary,
    description:
      skipLabels.length > 0
        ? `Automatisch verwaltet vom FISI-Organizer (pausiert automatisch bei: ${skipLabels.join(', ')}).`
        : 'Automatisch verwaltet vom FISI-Organizer.',
    start: { dateTime: formatIsoDateTimeWithOffset(firstValidDate, series.startTime), timeZone: tz },
    end: { dateTime: formatIsoDateTimeWithOffset(firstValidDate, series.endTime), timeZone: tz },
    recurrence
  };

  const signature = JSON.stringify({
    sigVersion: 2,
    summary: series.summary,
    weekdays: series.weekdays,
    startTime: series.startTime,
    endTime: series.endTime,
    firstValidDate,
    untilDate: end,
    tz,
    excludedDates
  });

  return { firstValidDate, excludedDates, totalIncluded, eventBody, signature };
}

/**
 * Synchronisiert alle aktiven intelligenten Serien mit dem Google Kalender.
 * Läuft ohne Duplikate und sendet nur API-Requests, wenn sich Ausnahmen/Daten geändert haben.
 * @param {{ force?: boolean, interactive?: boolean }} [options]
 */
export async function syncSmartCalendarSeries({ force = false, interactive = false } = {}) {
  if (activeSyncPromise) {
    return activeSyncPromise;
  }

  const run = async () => {
    const ds = getDriveState();
    if (!ds.connected || !ds.clientId || !navigator.onLine) {
      return { ok: false, reason: 'offline-or-disconnected' };
    }

    const [seriesList, vacations] = await Promise.all([
      loadSmartCalendarSeries(),
      loadVacations()
    ]);

    let listChanged = false;
    let syncedCount = 0;
    let scopeMissing = false;

    const updatedList = [];

    for (const s of seriesList) {
      const copy = { ...s };
      const targetCalId = copy.googleCalendarId || ds.calendarId || 'primary';

      if (!copy.enabled) {
        if (copy.googleCalendarEventId) {
          const delRes = await deleteGoogleCalendarEvent(copy.googleCalendarEventId, targetCalId);
          if (delRes.ok) {
            copy.googleCalendarEventId = null;
            copy.googleCalendarId = null;
            copy.lastSyncSignature = null;
            listChanged = true;
          } else if (delRes.reason === 'scope-missing') {
            scopeMissing = true;
          }
        }
        updatedList.push(copy);
        continue;
      }

      const plan = computeSmartSeriesPlan(copy, vacations);
      const fullSignature = `${targetCalId}|${plan.signature}`;

      if (!plan.eventBody) {
        updatedList.push(copy);
        continue;
      }

      if (!force && copy.googleCalendarEventId && copy.lastSyncSignature === fullSignature) {
        updatedList.push(copy);
        continue;
      }

      const res = await upsertRecurringGoogleCalendarEvent({
        eventId: copy.googleCalendarEventId,
        calendarId: targetCalId,
        eventBody: plan.eventBody,
        interactive
      });

      if (res.ok) {
        copy.googleCalendarEventId = res.eventId;
        copy.googleCalendarId = res.calendarId;
        copy.lastSyncSignature = `${res.calendarId}|${plan.signature}`;
        listChanged = true;
        syncedCount += 1;
      } else if (res.reason === 'scope-missing') {
        scopeMissing = true;
      }

      updatedList.push(copy);
    }

    if (listChanged) {
      await setSetting(SMART_SERIES_SETTING_KEY, updatedList);
    }

    if (scopeMissing) {
      return { ok: false, reason: 'scope-missing', syncedCount };
    }
    return { ok: true, syncedCount };
  };

  activeSyncPromise = run().finally(() => {
    activeSyncPromise = null;
  });

  return activeSyncPromise;
}

/**
 * Trägt alle Urlaube aus dem Wochenplan automatisch als ganztägige (mehrtägige) Termine
 * in den Google Kalender ein, sofern noch nicht vorhanden.
 * @param {{ interactive?: boolean }} [options]
 */
export async function syncVacationsToGoogleCalendar({ interactive = false } = {}) {
  if (activeVacationsSyncPromise) {
    return activeVacationsSyncPromise;
  }

  const run = async () => {
    const ds = getDriveState();
    if (!ds.connected || !ds.clientId || !navigator.onLine) {
      return { ok: false, reason: 'offline-or-disconnected', syncedCount: 0 };
    }

    const vacations = await loadVacations();
    const needsSync = vacations.some((v) => !v.googleCalendarEventId);
    if (!needsSync) {
      return { ok: true, syncedCount: 0 };
    }

    let changed = false;
    let syncedCount = 0;
    let scopeMissing = false;
    const updated = [];

    for (const v of vacations) {
      if (v.googleCalendarEventId) {
        updated.push(v);
        continue;
      }
      const res = await syncVacationEntryToGoogleCalendar(v, { interactive });
      if (res.ok && res.eventId) {
        updated.push({
          ...v,
          googleCalendarEventId: res.eventId,
          googleCalendarId: res.calendarId || ds.calendarId || 'primary'
        });
        changed = true;
        syncedCount += 1;
      } else {
        if (res.reason === 'scope-missing') scopeMissing = true;
        updated.push(v);
      }
    }

    if (changed) {
      await saveVacationsList(updated);
    }

    if (scopeMissing) {
      return { ok: false, reason: 'scope-missing', syncedCount };
    }
    return { ok: true, syncedCount };
  };

  activeVacationsSyncPromise = run().finally(() => {
    activeVacationsSyncPromise = null;
  });

  return activeVacationsSyncPromise;
}

/**
 * Öffnet das Modal zum Verwalten automatischer Betriebs-Terminserien (z. B. Team-Meeting Mo & Do 14:00).
 * @param {{ onChanged?: () => void }} [options]
 */
export async function openSmartSeriesModal({ onChanged = null } = {}) {
  const root = document.getElementById('modal-root');
  if (!root) return;

  const previouslyFocused = document.activeElement;
  let [seriesList, vacations, birthdays] = await Promise.all([
    loadSmartCalendarSeries(),
    loadVacations(),
    loadBirthdays()
  ]);
  let birthdaysOpen = false;
  let bdayInViewCloseTimer = null;
  let bdayAwayCloseTimer = null;
  let bdayLeftAt = null;
  const BDAY_AWAY_CLOSE_MS = 15 * 60 * 1000;
  const BDAY_IN_VIEW_CLOSE_MS = 60 * 60 * 1000;

  const backdrop = document.createElement('div');
  backdrop.className = 'modal-backdrop modal-backdrop--smooth';

  const clearBdayTimers = () => {
    if (bdayInViewCloseTimer !== null) {
      window.clearTimeout(bdayInViewCloseTimer);
      bdayInViewCloseTimer = null;
    }
    if (bdayAwayCloseTimer !== null) {
      window.clearTimeout(bdayAwayCloseTimer);
      bdayAwayCloseTimer = null;
    }
  };

  const setBirthdaysOpenSmooth = (open) => {
    birthdaysOpen = Boolean(open);
    const section = backdrop.querySelector('#smart-birthdays-section');
    const toggleBtn = backdrop.querySelector('#btn-toggle-birthdays');
    if (section) section.classList.toggle('is-open', birthdaysOpen);
    if (toggleBtn) toggleBtn.setAttribute('aria-expanded', birthdaysOpen ? 'true' : 'false');
    clearBdayTimers();
    bdayLeftAt = null;
    if (birthdaysOpen && document.visibilityState === 'visible') {
      bdayInViewCloseTimer = window.setTimeout(() => {
        bdayInViewCloseTimer = null;
        setBirthdaysOpenSmooth(false);
      }, BDAY_IN_VIEW_CLOSE_MS);
    }
  };

  const onVisibilityChange = () => {
    if (!birthdaysOpen) return;
    if (document.visibilityState === 'hidden') {
      if (bdayInViewCloseTimer !== null) {
        window.clearTimeout(bdayInViewCloseTimer);
        bdayInViewCloseTimer = null;
      }
      bdayLeftAt = Date.now();
      bdayAwayCloseTimer = window.setTimeout(() => {
        bdayAwayCloseTimer = null;
        setBirthdaysOpenSmooth(false);
      }, BDAY_AWAY_CLOSE_MS);
    } else if (document.visibilityState === 'visible') {
      if (bdayAwayCloseTimer !== null) {
        window.clearTimeout(bdayAwayCloseTimer);
        bdayAwayCloseTimer = null;
      }
      if (bdayLeftAt !== null && Date.now() - bdayLeftAt >= BDAY_AWAY_CLOSE_MS) {
        bdayLeftAt = null;
        requestAnimationFrame(() => setBirthdaysOpenSmooth(false));
      } else {
        bdayLeftAt = null;
        setBirthdaysOpenSmooth(true);
      }
    }
  };

  const close = () => {
    clearBdayTimers();
    document.removeEventListener('keydown', onKeyDown);
    document.removeEventListener('visibilitychange', onVisibilityChange);
    backdrop.classList.remove('is-visible');
    window.setTimeout(() => {
      if (backdrop.parentNode === root) root.innerHTML = '';
      if (previouslyFocused && typeof previouslyFocused.focus === 'function') {
        previouslyFocused.focus({ preventScroll: true });
      }
    }, 260);
  };

  const onKeyDown = (ev) => {
    if (ev.key === 'Escape') {
      ev.preventDefault();
      close();
    }
  };

  const render = () => {
    const ds = getDriveState();

    const cardsHtml = seriesList
      .map((s) => {
        const plan = computeSmartSeriesPlan(s, vacations);
        const dayText = s.weekdays
          .map((code) => WEEKDAY_META.find((m) => m.code === code)?.label || code)
          .join(' & ');
        const skips = [];
        if (s.skipHolidays) skips.push('Feiertage');
        if (s.skipSchool) skips.push('Berufsschule');
        if (s.skipVacation) skips.push('Urlaub');

        return `
          <article class="smart-series-card ${s.enabled ? '' : 'is-disabled'}" data-series-id="${escapeHtml(s.id)}">
            <div class="smart-series-card__top">
              <div>
                <h3 class="smart-series-card__title">${escapeHtml(s.summary)}</h3>
                <p class="smart-series-card__meta">
                  Jeden ${escapeHtml(dayText)} · ${escapeHtml(s.startTime)} – ${escapeHtml(s.endTime)} Uhr · bis ${escapeHtml(formatShortDateDE(s.untilDate))}
                </p>
              </div>
              <label class="switch" aria-label="${escapeHtml(s.summary)} aktivieren">
                <input type="checkbox" class="switch__input" data-series-toggle="${escapeHtml(s.id)}" ${s.enabled ? 'checked' : ''}>
                <span class="switch__track" aria-hidden="true"><span class="switch__thumb"></span></span>
              </label>
            </div>

            <div class="smart-series-card__badges">
              ${
                skips.length > 0
                  ? `<span class="hw-pill hw-pill--warning">Ohne ${escapeHtml(skips.join(', '))} (${pluralizeDE(plan.excludedDates.length, 'Ausnahme', 'Ausnahmen')})</span>`
                  : ''
              }
              <span class="hw-pill ${s.googleCalendarEventId ? 'hw-pill--accent' : 'hw-pill--neutral'}">
                ${s.googleCalendarEventId ? 'Im Google Kalender aktiv' : ds.connected ? 'Bereit zur Übertragung' : 'Google nicht verbunden'}
              </span>
            </div>

            <div class="smart-series-card__edit">
              <div class="smart-series-days" role="group" aria-label="Wochentage">
                ${WEEKDAY_META.map(
                  (m) => `
                    <button
                      type="button"
                      class="wochenplan-filter-btn ${s.weekdays.includes(m.code) ? 'is-active' : ''}"
                      data-series-day="${escapeHtml(s.id)}"
                      data-day-code="${m.code}"
                    >${m.label}</button>
                  `
                ).join('')}
              </div>
              <div class="smart-series-times">
                <input type="time" class="form-control form-control--sm" data-series-start="${escapeHtml(s.id)}" value="${escapeHtml(s.startTime)}" aria-label="Start-Uhrzeit">
                <span>–</span>
                <input type="time" class="form-control form-control--sm" data-series-end="${escapeHtml(s.id)}" value="${escapeHtml(s.endTime)}" aria-label="End-Uhrzeit">
              </div>
            </div>
          </article>
        `;
      })
      .join('');

    backdrop.innerHTML = `
      <div class="modal-dialog modal-dialog--smart-series" role="dialog" aria-modal="true" aria-labelledby="smart-series-title">
        <div class="preview-modal__header">
          <div class="preview-modal__meta">
            <h2 id="smart-series-title" class="modal-dialog__title">Regelmäßige Termine</h2>
            <p class="preview-modal__subtitle">
              Pausiert automatisch bei Feiertagen, Berufsschule &amp; eingetragenem Urlaub aus deinem Wochenplan.
            </p>
          </div>
        </div>

        <div class="smart-series-list">
          ${cardsHtml}

          <section class="smart-birthdays-section ${birthdaysOpen ? 'is-open' : ''}" id="smart-birthdays-section">
            <div
              class="smart-birthdays-section__summary"
              role="button"
              tabindex="0"
              aria-expanded="${birthdaysOpen ? 'true' : 'false'}"
              id="btn-toggle-birthdays"
            >
              <div class="smart-birthdays-section__left">
                <span class="smart-birthdays-section__chevron" aria-hidden="true">▾</span>
                <span class="smart-birthdays-section__dot" aria-hidden="true"></span>
                <span class="smart-birthdays-section__title">Geburtstage</span>
                <span class="smart-birthdays-section__count">${birthdays.length}</span>
              </div>
              <span class="smart-birthdays-section__hint">Jährlich · leuchtender Punkt</span>
            </div>

            <div class="smart-birthdays-section__collapse">
              <div class="smart-birthdays-section__collapse-inner">
                <div class="smart-birthdays-section__body">
                  <form class="smart-birthday-form" id="form-smart-birthday">
                    <div class="form-field">
                      <label class="form-label" for="input-bday-name">Name</label>
                      <input type="text" id="input-bday-name" class="form-control form-control--sm" required autocomplete="off">
                    </div>
                    <div class="form-field">
                      <label class="form-label" for="input-bday-date">Datum</label>
                      <input type="date" id="input-bday-date" class="form-control form-control--sm" required>
                    </div>
                    <button type="submit" class="btn btn--primary btn--sm">
                      ${ICONS.plus}
                      <span>Hinzufügen</span>
                    </button>
                  </form>

                  ${
                    birthdays.length > 0
                      ? `
                        <ul class="smart-birthday-list" role="list">
                          ${birthdays
                            .map((b) => {
                              const [mm, dd] = b.monthDay.split('-');
                              const dateDisplay = `${dd}.${mm}.${b.birthYear ? b.birthYear : ''}`;
                              return `
                                <li class="smart-birthday-item">
                                  <div class="smart-birthday-item__left">
                                    <span class="smart-birthdays-section__dot" aria-hidden="true"></span>
                                    <span class="smart-birthday-item__date">${escapeHtml(dateDisplay)}</span>
                                    <span class="smart-birthday-item__name">${escapeHtml(b.name)}</span>
                                  </div>
                                  <button
                                    type="button"
                                    class="gedanken-check-item__del"
                                    data-bday-delete="${escapeHtml(b.id)}"
                                    aria-label="${escapeHtml(b.name)} entfernen"
                                    title="Entfernen"
                                  >×</button>
                                </li>
                              `;
                            })
                            .join('')}
                        </ul>
                      `
                      : '<p class="smart-birthday-empty">Noch keine Geburtstage eingetragen.</p>'
                  }
                </div>
              </div>
            </div>
          </section>
        </div>

        <p class="smart-series-hint">
          Tipp: Sobald du im <strong>Wochenplan</strong> einen neuen Urlaub einträgst oder wir später den Berufsschulplan 2027/2028 einpflegen, werden deine regelmäßigen Google-Kalender-Termine automatisch aktualisiert.
        </p>

        <div class="modal-dialog__actions">
          <button type="button" class="btn btn--ghost btn--sm" data-series-close>Schließen</button>
          <button type="button" class="btn btn--primary" id="btn-sync-smart-series" ${ds.connected ? '' : 'disabled'}>
            ${ICONS.calendar}
            <span>Jetzt in Google Kalender übernehmen</span>
          </button>
        </div>
      </div>
    `;
  };

  render();
  root.innerHTML = '';
  root.appendChild(backdrop);
  document.addEventListener('keydown', onKeyDown);
  document.addEventListener('visibilitychange', onVisibilityChange);

  const renderBirthdaysListInPlace = () => {
    const countEl = backdrop.querySelector('.smart-birthdays-section__count');
    if (countEl) countEl.textContent = String(birthdays.length);
    const bodyEl = backdrop.querySelector('.smart-birthdays-section__body');
    if (!bodyEl) return;
    const oldList = bodyEl.querySelector('.smart-birthday-list, .smart-birthday-empty');
    if (oldList) oldList.remove();
    const wrapper = document.createElement('div');
    wrapper.innerHTML =
      birthdays.length > 0
        ? `
          <ul class="smart-birthday-list" role="list">
            ${birthdays
              .map((b) => {
                const [mm, dd] = b.monthDay.split('-');
                const dateDisplay = `${dd}.${mm}.${b.birthYear ? b.birthYear : ''}`;
                return `
                  <li class="smart-birthday-item">
                    <div class="smart-birthday-item__left">
                      <span class="smart-birthdays-section__dot" aria-hidden="true"></span>
                      <span class="smart-birthday-item__date">${escapeHtml(dateDisplay)}</span>
                      <span class="smart-birthday-item__name">${escapeHtml(b.name)}</span>
                    </div>
                    <button
                      type="button"
                      class="gedanken-check-item__del"
                      data-bday-delete="${escapeHtml(b.id)}"
                      aria-label="${escapeHtml(b.name)} entfernen"
                      title="Entfernen"
                    >×</button>
                  </li>
                `;
              })
              .join('')}
          </ul>
        `
        : '<p class="smart-birthday-empty">Noch keine Geburtstage eingetragen.</p>';
    if (wrapper.firstElementChild) {
      bodyEl.appendChild(wrapper.firstElementChild);
    }
  };

  const persistList = async () => {
    await setSetting(SMART_SERIES_SETTING_KEY, seriesList);
  };

  backdrop.addEventListener('change', async (ev) => {
    const toggle = ev.target.closest('[data-series-toggle]');
    if (toggle) {
      const id = toggle.dataset.seriesToggle;
      seriesList = seriesList.map((s) => (s.id === id ? { ...s, enabled: toggle.checked } : s));
      await persistList();
      render();
      return;
    }

    const startEl = ev.target.closest('[data-series-start]');
    if (startEl) {
      const id = startEl.dataset.seriesStart;
      seriesList = seriesList.map((s) => (s.id === id ? { ...s, startTime: startEl.value || '14:00' } : s));
      await persistList();
      render();
      return;
    }

    const endEl = ev.target.closest('[data-series-end]');
    if (endEl) {
      const id = endEl.dataset.seriesEnd;
      seriesList = seriesList.map((s) => (s.id === id ? { ...s, endTime: endEl.value || '15:00' } : s));
      await persistList();
      render();
    }
  });

  backdrop.addEventListener('submit', async (ev) => {
    const bdayForm = ev.target.closest('#form-smart-birthday');
    if (!bdayForm) return;
    ev.preventDefault();
    const nameEl = bdayForm.querySelector('#input-bday-name');
    const dateEl = bdayForm.querySelector('#input-bday-date');
    const name = nameEl?.value?.trim() || '';
    const date = dateEl?.value?.trim() || '';
    if (!name || !date) return;

    birthdays = await addBirthday({ name, date });
    if (nameEl) nameEl.value = '';
    if (dateEl) dateEl.value = '';
    renderBirthdaysListInPlace();
    setBirthdaysOpenSmooth(true);
    showToast(`Geburtstag von ${name} eingetragen.`, { tone: 'success' });
    if (typeof onChanged === 'function') onChanged();
  });

  backdrop.addEventListener('keydown', (ev) => {
    const toggleBday = ev.target.closest('#btn-toggle-birthdays');
    if (toggleBday && (ev.key === 'Enter' || ev.key === ' ')) {
      ev.preventDefault();
      setBirthdaysOpenSmooth(!birthdaysOpen);
    }
  });

  backdrop.addEventListener('click', async (ev) => {
    if (ev.target === backdrop || ev.target.closest('[data-series-close]')) {
      close();
      return;
    }

    const toggleBday = ev.target.closest('#btn-toggle-birthdays');
    if (toggleBday) {
      setBirthdaysOpenSmooth(!birthdaysOpen);
      return;
    }

    const delBdayBtn = ev.target.closest('[data-bday-delete]');
    if (delBdayBtn) {
      const id = delBdayBtn.dataset.bdayDelete;
      birthdays = await removeBirthday(id);
      renderBirthdaysListInPlace();
      setBirthdaysOpenSmooth(true);
      showToast('Geburtstag entfernt.', { tone: 'info' });
      if (typeof onChanged === 'function') onChanged();
      return;
    }

    const dayBtn = ev.target.closest('[data-series-day]');
    if (dayBtn) {
      const id = dayBtn.dataset.seriesDay;
      const code = dayBtn.dataset.dayCode;
      seriesList = seriesList.map((s) => {
        if (s.id !== id) return s;
        const has = s.weekdays.includes(code);
        const nextDays = has ? s.weekdays.filter((c) => c !== code) : [...s.weekdays, code];
        if (nextDays.length === 0) return s; // mindestens 1 Wochentag
        const ordered = WEEKDAY_META.map((m) => m.code).filter((c) => nextDays.includes(c));
        return { ...s, weekdays: ordered };
      });
      await persistList();
      render();
      return;
    }

    const syncBtn = ev.target.closest('#btn-sync-smart-series');
    if (syncBtn && !syncBtn.disabled) {
      syncBtn.disabled = true;
      syncBtn.innerHTML = `${ICONS.calendar}<span>Übertrage…</span>`;
      const res = await syncSmartCalendarSeries({ force: true, interactive: true });
      seriesList = await loadSmartCalendarSeries();
      render();
      if (res.ok) {
        showToast('Regelmäßige Termine erfolgreich mit Google Kalender abgeglichen.', { tone: 'success' });
        if (typeof onChanged === 'function') onChanged();
      } else if (res.reason === 'scope-missing') {
        showToast(
          'Schreibrecht für Google Kalender fehlt noch – bitte in den Einstellungen einmal „Trennen“ und „Mit Google verbinden“ klicken.',
          { tone: 'warning', duration: 6000 }
        );
      } else {
        showToast('Abgleich mit Google Kalender fehlgeschlagen.', { tone: 'danger' });
      }
    }
  });

  requestAnimationFrame(() => backdrop.classList.add('is-visible'));
}
