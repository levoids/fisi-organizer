/**
 * Startseite (Dashboard):
 * - 4 Hauptkacheln mit dynamischen Status-Infos direkt aus IndexedDB
 * - Dezenter Erinnerungs-Banner von Donnerstag bis Sonntag bei fehlendem
 *   oder noch als „Entwurf“ markiertem Berichtsheft der aktuellen Kalenderwoche.
 */

import { getDashboardSummary } from '../db.js';
import {
  formatBerichtsheftStatus,
  formatFullDateDE,
  formatShortDateDE,
  getBerichtsheftReminderState,
  getISOWeekInfo,
  parseIsoDate,
  pluralizeDE
} from '../date-utils.js';
import {
  TURNUS_LABEL,
  getActiveSchoolPlanReminder,
  getCurrentScheduleStatus,
  loadVacations,
  openWochenplanModal
} from '../school-schedule.js';
import {
  getDriveState,
  syncGoogleCalendar
} from '../google-drive.js';
import { ICONS, escapeHtml, showToast } from '../ui.js';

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

function filterUpcomingEvents(events, nowDate) {
  const nowMs = nowDate.getTime();
  const todayIso = `${nowDate.getFullYear()}-${String(nowDate.getMonth() + 1).padStart(2, '0')}-${String(nowDate.getDate()).padStart(2, '0')}`;
  return (Array.isArray(events) ? events : []).filter((ev) => {
    if (!ev || !ev.start) return false;
    if (ev.allDay) {
      if (ev.end) return ev.end > todayIso;
      return ev.start >= todayIso;
    }
    const endMs = Date.parse(ev.end || ev.start);
    return !Number.isFinite(endMs) || endMs >= nowMs;
  });
}

/**
 * Rendert die Startseite in den übergebenen Container.
 * @param {HTMLElement} container
 * @param {{ navigate: (route: string) => void, now?: Date }} context
 */
export async function renderDashboardView(container, context) {
  const now = context.now instanceof Date ? context.now : new Date();
  const weekInfo = getISOWeekInfo(now);
  const [summary, vacations] = await Promise.all([
    getDashboardSummary(weekInfo.weekKey),
    loadVacations()
  ]);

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
  const eSheets = summary.excelDetails?.sheets ?? 0;
  const eTotal = summary.excelDetails?.total ?? summary.counts.excel;
  let excelStatusText = pluralizeDE(eTotal, 'Tabelle', 'Tabellen');
  if (eTotal > 0 && eLinks > 0 && eSheets > 0) {
    excelStatusText = `${pluralizeDE(eTotal, 'Tabelle', 'Tabellen')} (${eLinks} ${eLinks === 1 ? 'Link' : 'Links'} · ${eSheets} Eigene)`;
  } else if (eTotal > 0 && eLinks > 0) {
    excelStatusText = `${pluralizeDE(eTotal, 'Tabelle', 'Tabellen')} (${pluralizeDE(eLinks, 'Team-Link', 'Team-Links')})`;
  }

  const tiles = [
    {
      route: 'berichtsheft',
      title: 'Berichtsheft',
      description: 'Wochenberichte strukturiert erfassen und Status im Blick behalten.',
      icon: ICONS.berichtsheft,
      statusText: berichtsheftStatus.text,
      statusTone: berichtsheftStatus.tone
    },
    {
      route: 'unterlagen',
      title: 'Unterrichtsunterlagen',
      description: 'Skripte, PDFs, Mitschriften und Fotos lokal organisiert ablegen.',
      icon: ICONS.unterlagen,
      statusText: unterlagenStatusText,
      statusTone: uFiles + uNotes > 0 ? 'accent' : 'muted'
    },
    {
      route: 'anleitungen',
      title: 'Anleitungen',
      description: 'Schritt-für-Schritt-Anleitungen, Abläufe und Dateien aus dem Betrieb.',
      icon: ICONS.guide,
      statusText: anleitungenStatusText,
      statusTone: aFiles + aNotes > 0 ? 'accent' : 'muted'
    },
    {
      route: 'tabellen',
      title: 'Tabellen',
      description: 'Tabellen, Subnetting-Hilfen und Kalkulationen schnell abrufbar.',
      icon: ICONS.excel,
      statusText: excelStatusText,
      statusTone: eTotal > 0 ? 'accent' : 'muted'
    },
    {
      route: 'glossar',
      title: 'Glossar',
      description: 'IT-Fachbegriffe und betriebliche Abkürzungen sammeln und nachschlagen.',
      icon: ICONS.fremdwoerter,
      statusText: pluralizeDE(summary.counts.fremdwoerter, 'Begriff', 'Begriffe'),
      statusTone: summary.counts.fremdwoerter > 0 ? 'accent' : 'muted'
    }
  ];

  const reminderHtml = reminder.show
    ? `
      <section class="reminder-banner" role="region" aria-label="Berichtsheft-Erinnerung">
        <div class="reminder-banner__content">
          <span class="reminder-banner__icon">${ICONS.bell}</span>
          <div>
            <h2 class="reminder-banner__title">
              Berichtsheft für ${escapeHtml(reminder.weekInfo.label)} noch offen
            </h2>
            <p class="reminder-banner__text">
              ${
                reminder.reason === 'draft'
                  ? `Dein Eintrag für ${escapeHtml(reminder.weekInfo.label)} steht noch auf „Entwurf“. Vergiss nicht, ihn bis zum Wochenende abzuschließen.`
                  : `Für ${escapeHtml(reminder.weekInfo.label)} wurde noch kein Berichtsheft-Eintrag angelegt.`
              }
            </p>
          </div>
        </div>
        <button type="button" class="btn btn--primary btn--sm" data-navigate="berichtsheft">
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
      ? `Diese Woche: Berufsschule (${TURNUS_LABEL} · ${weekInfo.label})`
      : `Diese Woche: Betrieb (${weekInfo.label})`;

  const scheduleBannerHtml = `
    <section class="schedule-strip ${scheduleStripClass}" aria-label="Wochenplan-Status ${TURNUS_LABEL}">
      <div class="schedule-strip__info">
        <span class="schedule-strip__icon">${ICONS.calendar}</span>
        <div class="schedule-strip__text">
          <div class="schedule-strip__title-row">
            <span class="schedule-strip__title">${escapeHtml(scheduleTitleText)}</span>
          </div>
          <p class="schedule-strip__meta">${escapeHtml(nextBlockText)}</p>
          ${
            scheduleStatus.currentWeekNoteLines?.length
              ? `
                <div class="blockplan-row__notes">
                  ${scheduleStatus.currentWeekNoteLines
                    .map((line) => `<p class="blockplan-row__note">${escapeHtml(line)}</p>`)
                    .join('')}
                </div>
              `
              : ''
          }
        </div>
      </div>
      <div class="schedule-strip__actions">
        <button type="button" class="btn btn--ghost btn--sm" id="btn-dashboard-add-vacation">
          ${ICONS.plus}
          <span>Urlaub</span>
        </button>
        <button type="button" class="btn btn--secondary btn--sm" id="btn-dashboard-blockplan">
          ${ICONS.calendar}
          <span>Wochenplan</span>
        </button>
      </div>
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
              Lade den neuen OSZ-IMT-Plan für ${TURNUS_LABEL} herunter, damit wir ihn gemeinsam einbauen – danach verschwindet dieser Hinweis.
            </p>
          </div>
        </div>
        <button type="button" class="btn btn--secondary btn--sm" data-open-plan-reminder>
          ${ICONS.calendar}
          <span>Wochenplan</span>
        </button>
      </section>
    `
    : '';

  const upcomingCalendarEvents = filterUpcomingEvents(driveState.calendarEvents, now);

  let calendarBodyHtml = '';
  if (!driveState.connected) {
    calendarBodyHtml = `
      <div class="calendar-connect-hint">
        <p class="calendar-connect-hint__text">
          Verbinde deinen Google Kalender in den Einstellungen, um deine nächsten Termine automatisch hier aufzulisten.
        </p>
        <button type="button" class="btn btn--secondary btn--sm" data-navigate="einstellungen">
          ${ICONS.calendar}
          <span>In Einstellungen verbinden</span>
        </button>
      </div>
    `;
  } else if (driveState.calendarError && upcomingCalendarEvents.length === 0) {
    calendarBodyHtml = `
      <div class="drive-error-box" role="alert">
        ${escapeHtml(driveState.calendarError)}
      </div>
    `;
  } else if (upcomingCalendarEvents.length === 0) {
    calendarBodyHtml = `
      <p class="calendar-empty-text">
        Keine anstehenden Termine im ausgewählten Kalender („${escapeHtml(driveState.calendarName || 'Hauptkalender')}“).
      </p>
    `;
  } else {
    calendarBodyHtml = `
      <ul class="important-dates-list">
        ${upcomingCalendarEvents
          .map((ev) => {
            const whenText = formatCalendarEventWhen(ev);
            const inner = `
              <div class="important-dates-list__main">
                <span class="important-dates-list__label">${escapeHtml(ev.summary)}</span>
                ${ev.location ? `<span class="important-dates-list__location">${escapeHtml(ev.location)}</span>` : ''}
              </div>
              <span class="important-dates-list__value">${escapeHtml(whenText)}</span>
            `;

            if (ev.htmlLink) {
              return `
                <li class="important-dates-list__item important-dates-list__item--link">
                  <a
                    href="${escapeHtml(ev.htmlLink)}"
                    target="_blank"
                    rel="noopener noreferrer"
                    class="important-dates-list__anchor"
                  >
                    ${inner}
                  </a>
                </li>
              `;
            }

            return `<li class="important-dates-list__item">${inner}</li>`;
          })
          .join('')}
      </ul>
    `;
  }

  const importantDatesHtml = `
    <section class="card dashboard-dates-card" aria-labelledby="dashboard-dates-title">
      <div class="dashboard-dates-card__header">
        <div>
          <h2 id="dashboard-dates-title" class="card__title">Wichtige Termine</h2>
          <p class="card__desc">
            ${
              driveState.connected
                ? `Google Kalender · ${escapeHtml(driveState.calendarName || 'Hauptkalender')}`
                : 'Google Kalender (nicht verbunden)'
            }
          </p>
        </div>
        ${
          driveState.connected
            ? `
              <button type="button" class="btn btn--secondary btn--sm" id="btn-dashboard-refresh-calendar">
                ${ICONS.refresh}
                <span>Aktualisieren</span>
              </button>
            `
            : ''
        }
      </div>
      ${calendarBodyHtml}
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
    ${schoolPlanReminderHtml}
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

    <section class="dashboard-meta-strip" aria-label="Statusübersicht">
      <div class="dashboard-meta-strip__group">
        <span>${escapeHtml(pluralizeDE(summary.totalActive, 'aktiver Datensatz', 'aktive Datensätze'))} lokal gespeichert</span>
        <span>·</span>
        <span>${escapeHtml(trashInfoText)}</span>
      </div>
      <div class="dashboard-meta-strip__group">
        <button type="button" class="dashboard-meta-strip__link" data-navigate="papierkorb">Papierkorb</button>
        <button type="button" class="dashboard-meta-strip__link" data-navigate="einstellungen">Backup &amp; Einstellungen</button>
      </div>
    </section>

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

  const openPlan = (openVacationForm = false) => {
    openWochenplanModal({
      navigate: context.navigate,
      openVacationForm,
      onChanged: () => renderDashboardView(container, context)
    });
  };

  const addVacationBtn = container.querySelector('#btn-dashboard-add-vacation');
  if (addVacationBtn) {
    addVacationBtn.addEventListener('click', () => openPlan(true));
  }

  const blockplanBtn = container.querySelector('#btn-dashboard-blockplan');
  if (blockplanBtn) {
    blockplanBtn.addEventListener('click', () => openPlan(false));
  }

  const reminderPlanBtn = container.querySelector('[data-open-plan-reminder]');
  if (reminderPlanBtn) {
    reminderPlanBtn.addEventListener('click', () => openPlan(false));
  }

  const refreshCalBtn = container.querySelector('#btn-dashboard-refresh-calendar');
  if (refreshCalBtn) {
    refreshCalBtn.addEventListener('click', async () => {
      refreshCalBtn.disabled = true;
      try {
        const res = await syncGoogleCalendar({ interactive: true });
        if (res.ok) {
          showToast('Google Kalender aktualisiert.', { tone: 'success' });
          await renderDashboardView(container, context);
        } else if (res.error) {
          showToast(res.error, { tone: 'danger', duration: 5000 });
        }
      } finally {
        refreshCalBtn.disabled = false;
      }
    });
  }
}
