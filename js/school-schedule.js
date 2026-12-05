/**
 * Wochenplan für Klasse C (Ausbildungsjahr 2026/2027 · alle Kalenderwochen ab 01.09.2026 bis Ende Sommerferien 13.08.2027).
 * - Alle 50 Kalenderwochen: 12 Berufsschulblöcke (54 Unterrichtstage) + alle Betriebswochen (inkl. Ferien!)
 * - Gesetzliche Berliner Feiertage werden kompakt ohne Feiertagsnamen als „Frei“ angezeigt
 * - Persistente Urlaubsverwaltung in IndexedDB (settings-Store, inkl. Backup)
 * - Automatisches Vorausfüllen des Tagestyps („Urlaub“ / „Berufsschule“ / „Betrieb“) im Berichtsheft (Stunden bleiben leer)
 * - Startseiten-Status + interaktives Wochenplan-Modal mit Filter, Urlaubs-Button & Direktsprung ins Berichtsheft
 */

import { STORES, getActiveRecords, getSetting, saveRecord, setSetting } from './db.js';
import { deleteGoogleCalendarEvent } from './google-drive.js';
import {
  MS_PER_DAY,
  addDaysToIsoDate,
  formatShortDateDE,
  getISOWeekFromDateString,
  getISOWeekInfo,
  normalizeBerichtsheftStatus,
  parseIsoDate,
  pluralizeDE
} from './date-utils.js';
import { ICONS, escapeHtml, showToast } from './ui.js';

export const TURNUS_LABEL = 'Klasse C';
export const SCHOOL_YEAR_LABEL = 'Ausbildung 01.09.2026 – 31.08.2029';
export const APPRENTICESHIP_START_DATE = '2026-09-01';
export const APPRENTICESHIP_END_DATE = '2029-08-31';
export const VACATIONS_SETTING_KEY = 'wochenplanVacations';
export const VACATION_QUOTA_SETTING_KEY = 'wochenplanVacationQuota';
export const DEFAULT_ANNUAL_VACATION_DAYS = 30;
export const DEFAULT_VACATION_QUOTAS_BY_YEAR = Object.freeze({
  2026: 10,
  2027: 30,
  2028: 30,
  2029: 20
});
const VACATION_QUOTA_YEARS = Object.freeze([2026, 2027, 2028, 2029]);

/**
 * Bereits in der App hinterlegte Schuljahre.
 * Sobald ein neues Schuljahr (z. B. '2027/2028') gemeinsam eingepflegt wird,
 * wird der dazugehörige Erinnerungs-Banner automatisch entfernt.
 */
export const LOADED_SCHOOL_YEARS = Object.freeze(['2026/2027']);

/**
 * Automatische Erinnerungen für neue OSZ-IMT-Wochenpläne (Ausbildung bis 31.08.2029):
 * Aktiv ab 1 Woche vor Sommerferienende (Berlin) bis 1 Monat nach Sommerferienende.
 */
export const SCHOOL_PLAN_REMINDERS = Object.freeze([
  {
    schoolYear: '2027/2028',
    summerBreakEnd: '2027-08-15',
    schoolStart: '2027-08-16',
    remindFrom: '2027-08-08',
    remindUntil: '2027-09-15'
  },
  {
    schoolYear: '2028/2029',
    summerBreakEnd: '2028-08-12',
    schoolStart: '2028-08-14',
    remindFrom: '2028-08-05',
    remindUntil: '2028-09-12'
  }
]);

export const TURNUS_C_BLOCKS = Object.freeze([
  {
    weekKey: '2026-W38',
    year: 2026,
    week: 38,
    startDate: '2026-09-14',
    endDate: '2026-09-18',
    schoolDates: ['2026-09-14', '2026-09-15', '2026-09-16', '2026-09-17', '2026-09-18'],
    freeDates: [],
    note: ''
  },
  {
    weekKey: '2026-W41',
    year: 2026,
    week: 41,
    startDate: '2026-10-05',
    endDate: '2026-10-09',
    schoolDates: ['2026-10-05', '2026-10-06', '2026-10-07', '2026-10-08', '2026-10-09'],
    freeDates: [],
    note: ''
  },
  {
    weekKey: '2026-W46',
    year: 2026,
    week: 46,
    startDate: '2026-11-09',
    endDate: '2026-11-13',
    schoolDates: ['2026-11-09', '2026-11-10', '2026-11-11', '2026-11-12', '2026-11-13'],
    freeDates: [],
    note: ''
  },
  {
    weekKey: '2026-W49',
    year: 2026,
    week: 49,
    startDate: '2026-11-30',
    endDate: '2026-12-04',
    schoolDates: ['2026-11-30', '2026-12-01', '2026-12-02', '2026-12-03', '2026-12-04'],
    freeDates: [],
    note: ''
  },
  {
    weekKey: '2026-W52',
    year: 2026,
    week: 52,
    startDate: '2026-12-21',
    endDate: '2026-12-25',
    schoolDates: ['2026-12-21', '2026-12-22'],
    freeDates: ['2026-12-23', '2026-12-24', '2026-12-25'],
    note: '23.–25.12.'
  },
  {
    weekKey: '2027-W03',
    year: 2027,
    week: 3,
    startDate: '2027-01-18',
    endDate: '2027-01-22',
    schoolDates: ['2027-01-18', '2027-01-19', '2027-01-20', '2027-01-21', '2027-01-22'],
    freeDates: [],
    note: ''
  },
  {
    weekKey: '2027-W07',
    year: 2027,
    week: 7,
    startDate: '2027-02-15',
    endDate: '2027-02-19',
    schoolDates: ['2027-02-15', '2027-02-16', '2027-02-17', '2027-02-18', '2027-02-19'],
    freeDates: [],
    note: ''
  },
  {
    weekKey: '2027-W10',
    year: 2027,
    week: 10,
    startDate: '2027-03-08',
    endDate: '2027-03-12',
    schoolDates: ['2027-03-09', '2027-03-10', '2027-03-11', '2027-03-12'],
    freeDates: ['2027-03-08'],
    note: '08.03.'
  },
  {
    weekKey: '2027-W15',
    year: 2027,
    week: 15,
    startDate: '2027-04-12',
    endDate: '2027-04-16',
    schoolDates: ['2027-04-12', '2027-04-13', '2027-04-14', '2027-04-15', '2027-04-16'],
    freeDates: [],
    note: ''
  },
  {
    weekKey: '2027-W18',
    year: 2027,
    week: 18,
    startDate: '2027-05-03',
    endDate: '2027-05-07',
    schoolDates: ['2027-05-03', '2027-05-04', '2027-05-05'],
    freeDates: ['2027-05-06', '2027-05-07'],
    note: '06.–07.05.'
  },
  {
    weekKey: '2027-W21',
    year: 2027,
    week: 21,
    startDate: '2027-05-24',
    endDate: '2027-05-28',
    schoolDates: ['2027-05-24', '2027-05-25', '2027-05-26', '2027-05-27', '2027-05-28'],
    freeDates: [],
    note: ''
  },
  {
    weekKey: '2027-W24',
    year: 2027,
    week: 24,
    startDate: '2027-06-14',
    endDate: '2027-06-18',
    schoolDates: ['2027-06-14', '2027-06-15', '2027-06-16', '2027-06-17', '2027-06-18'],
    freeDates: [],
    note: ''
  }
]);

export const SCHOOL_SPECIAL_DATES = Object.freeze([
  { label: 'Halbjahresende & Zeugnisausgabe', value: '29.01.2027' },
  { label: 'Stundenplanwechsel', value: '08.02.2027' },
  { label: 'Freier Tag (Berufsschule)', value: '07.05.2027' },
  { label: 'Sommerferien (Betriebszeit)', value: '01.07.2027 – 15.08.2027' }
]);

/* =========================================================================
   Gesetzliche Feiertage (Berlin) – ohne Feiertagsnamen für die Anzeige
   ========================================================================= */

const BERLIN_HOLIDAY_CACHE = new Map();

function computeEasterSundayIso(year) {
  const a = year % 19;
  const b = Math.floor(year / 100);
  const c = year % 100;
  const d = Math.floor(b / 4);
  const e = b % 4;
  const f = Math.floor((b + 8) / 25);
  const g = Math.floor((b - f + 1) / 3);
  const h = (19 * a + b - d - g + 15) % 30;
  const i = Math.floor(c / 4);
  const k = c % 4;
  const l = (32 + 2 * e + 2 * i - h - k) % 7;
  const m = Math.floor((a + 11 * h + 22 * l) / 451);
  const month = Math.floor((h + l - 7 * m + 114) / 31);
  const day = ((h + l - 7 * m + 114) % 31) + 1;
  return `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
}

/**
 * Liefert alle gesetzlichen Feiertage im Land Berlin für ein Jahr als Set<YYYY-MM-DD>.
 * @param {number} year
 * @returns {Set<string>}
 */
export function getBerlinPublicHolidaysSet(year) {
  const numYear = Number(year);
  if (!Number.isFinite(numYear) || numYear < 2000 || numYear > 2100) {
    return new Set();
  }
  if (BERLIN_HOLIDAY_CACHE.has(numYear)) {
    return BERLIN_HOLIDAY_CACHE.get(numYear);
  }

  const easter = computeEasterSundayIso(numYear);
  const set = new Set([
    `${numYear}-01-01`, // Neujahr
    `${numYear}-03-08`, // Internationaler Frauentag (Berlin)
    addDaysToIsoDate(easter, -2), // Karfreitag
    addDaysToIsoDate(easter, 1), // Ostermontag
    `${numYear}-05-01`, // Tag der Arbeit
    addDaysToIsoDate(easter, 39), // Christi Himmelfahrt
    addDaysToIsoDate(easter, 50), // Pfingstmontag
    `${numYear}-10-03`, // Tag der Deutschen Einheit
    `${numYear}-12-25`, // 1. Weihnachtsfeiertag
    `${numYear}-12-26` // 2. Weihnachtsfeiertag
  ]);

  if (numYear === 2028) {
    set.add('2028-06-17'); // Einmaliger gesetzlicher Feiertag Berlin 2028
  }

  BERLIN_HOLIDAY_CACHE.set(numYear, set);
  return set;
}

/**
 * Prüft, ob ein YYYY-MM-DD-Datum ein gesetzlicher Berliner Feiertag ist.
 * @param {string} isoDateStr
 * @returns {boolean}
 */
export function isBerlinPublicHoliday(isoDateStr) {
  if (!isoDateStr || typeof isoDateStr !== 'string' || isoDateStr.length < 4) return false;
  const year = Number(isoDateStr.slice(0, 4));
  return getBerlinPublicHolidaysSet(year).has(isoDateStr);
}

/* =========================================================================
   Kompakte Datumsformatierung (reine Daten, untereinander)
   ========================================================================= */

function formatDayMonth(isoDateStr) {
  const [, m, d] = isoDateStr.split('-');
  return `${d}.${m}.`;
}

/**
 * Zerlegt eine Liste von ISO-Daten in zusammenhängende [start, end]-Abschnitte.
 * @param {string[]} isoDates
 * @returns {Array<[string, string]>}
 */
function splitConsecutiveDateRuns(isoDates) {
  if (!Array.isArray(isoDates) || isoDates.length === 0) return [];
  const sorted = [...new Set(isoDates)].sort();
  const runs = [];
  let runStart = sorted[0];
  let runPrev = sorted[0];

  for (let idx = 1; idx < sorted.length; idx += 1) {
    const cur = sorted[idx];
    if (addDaysToIsoDate(runPrev, 1) === cur) {
      runPrev = cur;
    } else {
      runs.push([runStart, runPrev]);
      runStart = cur;
      runPrev = cur;
    }
  }
  runs.push([runStart, runPrev]);
  return runs;
}

/**
 * Formatiert einen einzelnen zusammenhängenden Abschnitt rein als Datum (z. B. "01.01.", "04.–06.01." oder "28.12. – 01.01.").
 * @param {string} from
 * @param {string} to
 * @returns {string}
 */
function formatPureDateRun(from, to) {
  if (from === to) {
    return formatDayMonth(from);
  }
  const [fy, fm, fd] = from.split('-');
  const [ty, tm, td] = to.split('-');
  if (fy === ty && fm === tm) {
    return `${fd}.–${td}.${tm}.`;
  }
  return `${fd}.${fm}. – ${td}.${tm}.`;
}

/* =========================================================================
   Vollständiger Wochenplan (alle 157 Kalenderwochen 01.09.2026 – 31.08.2029)
   ========================================================================= */

const SCHOOL_DAY_SET = new Set(TURNUS_C_BLOCKS.flatMap((b) => b.schoolDates));
const FREE_DAY_SET = new Set(TURNUS_C_BLOCKS.flatMap((b) => b.freeDates));
const BLOCK_BY_WEEK_KEY = new Map(TURNUS_C_BLOCKS.map((b) => [b.weekKey, b]));
const BLOCK_NUMBER_BY_WEEK_KEY = new Map(TURNUS_C_BLOCKS.map((b, idx) => [b.weekKey, idx + 1]));

export const TOTAL_TURNUS_C_DAYS = SCHOOL_DAY_SET.size; // 54 Tage (2026/2027)

function getTrainingYearForDate(isoDate) {
  if (isoDate < '2027-08-16') return '26/27';
  if (isoDate < '2028-08-14') return '27/28';
  return '28/29';
}

function buildWochenplanWeeks() {
  const weeks = [];
  let monday = '2026-08-31'; // KW 36 / 2026 (Ausbildungsbeginn 01.09.2026)
  const lastMonday = '2029-08-27'; // KW 35 / 2029 (Ausbildungsende 31.08.2029)

  while (monday <= lastMonday) {
    const iso = getISOWeekFromDateString(monday);
    const friday = addDaysToIsoDate(monday, 4);
    const allMonToFri = [0, 1, 2, 3, 4].map((off) => addDaysToIsoDate(monday, off));
    const activeWorkdays = allMonToFri.filter(
      (d) => d >= APPRENTICESHIP_START_DATE && d <= APPRENTICESHIP_END_DATE
    );
    const schoolBlock = BLOCK_BY_WEEK_KEY.get(iso.weekKey) || null;
    const blockNumber = BLOCK_NUMBER_BY_WEEK_KEY.get(iso.weekKey) || null;
    const holidayDates = activeWorkdays.filter((d) => isBerlinPublicHoliday(d));
    const schoolOnlyFreeDates = schoolBlock
      ? schoolBlock.freeDates.filter((d) => !isBerlinPublicHoliday(d))
      : [];

    weeks.push({
      weekKey: iso.weekKey,
      year: iso.isoYear,
      week: iso.week,
      trainingYear: getTrainingYearForDate(monday),
      startDate: monday,
      endDate: friday > APPRENTICESHIP_END_DATE ? APPRENTICESHIP_END_DATE : friday,
      displayStartDate: monday < APPRENTICESHIP_START_DATE ? APPRENTICESHIP_START_DATE : monday,
      workdays: activeWorkdays,
      schoolBlock,
      blockNumber,
      isSchoolWeek: Boolean(schoolBlock),
      holidayDates,
      schoolOnlyFreeDates
    });

    monday = addDaysToIsoDate(monday, 7);
  }

  return Object.freeze(weeks);
}

export const WOCHENPLAN_WEEKS = buildWochenplanWeeks();
const WEEK_PLAN_BY_KEY = new Map(WOCHENPLAN_WEEKS.map((w) => [w.weekKey, w]));

/* =========================================================================
   Urlaubsverwaltung (IndexedDB settings-Store)
   ========================================================================= */

let cachedVacations = [];

function normalizeVacationList(raw) {
  if (!Array.isArray(raw)) return [];
  return raw
    .filter(
      (v) =>
        v &&
        typeof v.startDate === 'string' &&
        typeof v.endDate === 'string' &&
        parseIsoDate(v.startDate) &&
        parseIsoDate(v.endDate) &&
        v.endDate >= v.startDate
    )
    .map((v) => ({
      id: typeof v.id === 'string' && v.id ? v.id : `vac_${v.startDate}_${v.endDate}`,
      startDate: v.startDate,
      endDate: v.endDate,
      note: typeof v.note === 'string' ? v.note.trim() : '',
      googleCalendarEventId: v.googleCalendarEventId || null,
      googleCalendarId: v.googleCalendarId || null
    }))
    .sort((a, b) => a.startDate.localeCompare(b.startDate) || a.endDate.localeCompare(b.endDate));
}

/**
 * Lädt alle gespeicherten Urlaube aus IndexedDB und aktualisiert den lokalen Cache.
 * @returns {Promise<Array<{ id: string, startDate: string, endDate: string, note: string }>>}
 */
export async function loadVacations() {
  try {
    const raw = await getSetting(VACATIONS_SETTING_KEY, []);
    cachedVacations = normalizeVacationList(raw);
  } catch (err) {
    console.error('[Wochenplan] Urlaube konnten nicht geladen werden:', err);
    cachedVacations = [];
  }
  return cachedVacations;
}

/**
 * Liefert die zuletzt geladenen Urlaube synchron zurück.
 */
export function getCachedVacations() {
  return cachedVacations;
}

/**
 * Speichert einen neuen Urlaubszeitraum in IndexedDB.
 * @param {{ startDate: string, endDate: string, note?: string }} entry
 */
export async function addVacation({ startDate, endDate, note = '' }) {
  const current = await loadVacations();
  const id =
    typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
      ? `vac_${crypto.randomUUID()}`
      : `vac_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;

  const next = normalizeVacationList([
    ...current,
    { id, startDate, endDate, note: String(note || '').trim() }
  ]);
  await setSetting(VACATIONS_SETTING_KEY, next);
  cachedVacations = next;
  return next;
}

/**
 * Entfernt einen gespeicherten Urlaub anhand der ID aus IndexedDB.
 * @param {string} id
 */
export async function removeVacation(id) {
  const current = await loadVacations();
  const removed = current.find((v) => v.id === id) || null;
  const next = current.filter((v) => v.id !== id);
  await setSetting(VACATIONS_SETTING_KEY, next);
  cachedVacations = next;
  if (removed?.googleCalendarEventId) {
    deleteGoogleCalendarEvent(removed.googleCalendarEventId, removed.googleCalendarId).catch(() => {});
  }
  return next;
}

/**
 * Speichert eine aktualisierte Urlaubsliste (z. B. nach Google-Kalender-Event-ID-Zuordnung).
 * @param {Array<object>} list
 */
export async function saveVacationsList(list) {
  const normalized = normalizeVacationList(list);
  await setSetting(VACATIONS_SETTING_KEY, normalized);
  cachedVacations = normalized;
  return normalized;
}

/**
 * Prüft, ob ein ISO-Datum in einem eingetragenen Urlaub liegt.
 * @param {string} isoDateStr
 * @param {Array<{ startDate: string, endDate: string }>} [vacations]
 * @returns {boolean}
 */
export function isVacationDate(isoDateStr, vacations = cachedVacations) {
  if (!isoDateStr || !Array.isArray(vacations) || vacations.length === 0) return false;
  return vacations.some((v) => isoDateStr >= v.startDate && isoDateStr <= v.endDate);
}

/**
 * Zählt die tatsächlichen Urlaubstage (Mo–Fr ohne gesetzliche Berliner Feiertage) in einem Zeitraum.
 * @param {string} startDate
 * @param {string} endDate
 * @returns {number}
 */
export function countVacationWorkdays(startDate, endDate) {
  if (!startDate || !endDate || endDate < startDate) return 0;
  let count = 0;
  let cur = startDate;
  let guard = 0;
  while (cur <= endDate && guard < 400) {
    const dt = parseIsoDate(cur);
    if (dt) {
      const dow = dt.getUTCDay();
      if (dow >= 1 && dow <= 5 && !isBerlinPublicHoliday(cur)) {
        count += 1;
      }
    }
    cur = addDaysToIsoDate(cur, 1);
    guard += 1;
  }
  return count;
}

/**
 * Zählt die Urlaubstage pro Kalenderjahr (dedupliziert, ohne Wochenenden & Berliner Feiertage).
 * @param {Array<{ startDate: string, endDate: string }>} vacations
 * @returns {Map<number, number>}
 */
export function countVacationDaysByYear(vacations = cachedVacations) {
  const uniqueDates = new Set();
  for (const v of vacations || []) {
    if (!v?.startDate || !v?.endDate || v.endDate < v.startDate) continue;
    let cur = v.startDate;
    let guard = 0;
    while (cur <= v.endDate && guard < 400) {
      const dt = parseIsoDate(cur);
      if (dt) {
        const dow = dt.getUTCDay();
        if (dow >= 1 && dow <= 5 && !isBerlinPublicHoliday(cur)) {
          uniqueDates.add(cur);
        }
      }
      cur = addDaysToIsoDate(cur, 1);
      guard += 1;
    }
  }

  const counts = new Map();
  for (const iso of uniqueDates) {
    const yr = Number(iso.slice(0, 4));
    counts.set(yr, (counts.get(yr) || 0) + 1);
  }
  return counts;
}

function normalizeVacationQuotas(raw) {
  const result = { ...DEFAULT_VACATION_QUOTAS_BY_YEAR };
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    for (const yr of VACATION_QUOTA_YEARS) {
      const val = Number(raw[yr] ?? raw[String(yr)]);
      if (Number.isFinite(val) && val >= 0 && val <= 60) {
        result[yr] = Math.round(val);
      }
    }
  }
  return result;
}

/**
 * Lädt das jährliche Urlaubskontingent pro Kalenderjahr (2026: 10, 2027: 30, 2028: 30, 2029: 20).
 * @returns {Promise<Record<number, number>>}
 */
export async function loadVacationQuota() {
  try {
    const stored = await getSetting(VACATION_QUOTA_SETTING_KEY, null);
    return normalizeVacationQuotas(stored);
  } catch {
    return { ...DEFAULT_VACATION_QUOTAS_BY_YEAR };
  }
}

/**
 * Speichert das Urlaubskontingent pro Kalenderjahr (2026–2029).
 * @param {Record<number, number>} quotasByYear
 * @returns {Promise<Record<number, number>>}
 */
export async function saveVacationQuota(quotasByYear) {
  const normalized = normalizeVacationQuotas(quotasByYear);
  await setSetting(VACATION_QUOTA_SETTING_KEY, normalized);
  return normalized;
}

/**
 * Berechnet für eine Wochenplan-Woche die Urlaubs- und Freizeit-Infos (reine Daten, untereinander).
 * @param {object} weekEntry
 * @param {Array<{ id: string, startDate: string, endDate: string, note: string }>} [vacations]
 */
export function getWeekDisplayMeta(weekEntry, vacations = cachedVacations) {
  const workdays = weekEntry.workdays || [];
  const holidayDates = weekEntry.holidayDates || [];
  const schoolOnlyFreeDates = weekEntry.schoolOnlyFreeDates || [];

  const vacationDates = workdays.filter(
    (d) => isVacationDate(d, vacations) && !isBerlinPublicHoliday(d)
  );
  const nonHolidayWorkdays = workdays.filter((d) => !isBerlinPublicHoliday(d));

  let vacationState = 'none'; // 'none' | 'partial' | 'full'
  if (vacationDates.length > 0) {
    vacationState =
      nonHolidayWorkdays.length > 0 && vacationDates.length >= nonHolidayWorkdays.length
        ? 'full'
        : 'partial';
  }

  // Alle freien Tage dieser Woche (Urlaub, Feiertage, unterrichtsfrei) vereinen und
  // jeden zusammenhängenden Abschnitt rein als Datum in einer eigenen Zeile untereinander ausgeben
  const allOffDates = [...vacationDates, ...holidayDates, ...schoolOnlyFreeDates];
  const noteLines = splitConsecutiveDateRuns(allOffDates).map(([from, to]) =>
    formatPureDateRun(from, to)
  );

  return {
    vacationDates,
    vacationState,
    holidayDates,
    schoolOnlyFreeDates,
    noteLines,
    compactNote: noteLines.join(', ')
  };
}

/* =========================================================================
   Tages- & Status-Abfragen
   ========================================================================= */

/**
 * Prüft, ob ein YYYY-MM-DD-Datum ein regulärer Berufsschultag im Turnus C ist.
 * @param {string} isoDateStr
 * @returns {boolean}
 */
export function isTurnusCSchoolDay(isoDateStr) {
  return Boolean(isoDateStr && SCHOOL_DAY_SET.has(isoDateStr));
}

/**
 * Prüft, ob ein YYYY-MM-DD-Datum ein unterrichtsfreier Tag innerhalb einer Turnus-C-Woche ist.
 * @param {string} isoDateStr
 * @returns {boolean}
 */
export function isTurnusCFreeDay(isoDateStr) {
  return Boolean(isoDateStr && FREE_DAY_SET.has(isoDateStr));
}

/**
 * Liefert den Turnus-C-Block für eine gegebene weekKey (z. B. "2026-W49") oder null.
 * @param {string} weekKey
 */
export function getTurnusCBlockByWeekKey(weekKey) {
  return BLOCK_BY_WEEK_KEY.get(weekKey) || null;
}

/**
 * Liefert den vollständigen Wochenplan-Eintrag für eine weekKey oder null.
 * @param {string} weekKey
 */
export function getWochenplanWeekByKey(weekKey) {
  return WEEK_PLAN_BY_KEY.get(weekKey) || null;
}

/**
 * Bestimmt den automatischen Standard-Tagestyp für einen Tag im Berichtsheft.
 * @param {string} isoDateStr
 * @param {Array<{ startDate: string, endDate: string }>} [vacations]
 * @returns {'Urlaub' | 'Berufsschule' | 'Betrieb'}
 */
export function getDefaultDayTypeForDate(isoDateStr, vacations = cachedVacations) {
  if (isVacationDate(isoDateStr, vacations)) return 'Urlaub';
  if (isTurnusCSchoolDay(isoDateStr)) return 'Berufsschule';
  return 'Betrieb';
}

function toLocalIsoDate(date) {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, '0');
  const d = String(date.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

/**
 * Prüft, ob aktuell eine Erinnerung zum Einpflegen eines neuen Wochenplans aktiv ist.
 * @param {Date} [date]
 */
export function getActiveSchoolPlanReminder(date = new Date()) {
  const todayIso = toLocalIsoDate(date);
  if (todayIso > APPRENTICESHIP_END_DATE) return null;

  return (
    SCHOOL_PLAN_REMINDERS.find(
      (entry) =>
        !LOADED_SCHOOL_YEARS.includes(entry.schoolYear) &&
        todayIso >= entry.remindFrom &&
        todayIso <= entry.remindUntil
    ) || null
  );
}

/**
 * Liefert die nächste geplante Erinnerung für ein noch nicht hinterlegtes Schuljahr.
 * @param {Date} [date]
 */
export function getNextPendingSchoolPlanReminder(date = new Date()) {
  const todayIso = toLocalIsoDate(date);
  if (todayIso > APPRENTICESHIP_END_DATE) return null;

  return (
    SCHOOL_PLAN_REMINDERS.find(
      (entry) =>
        !LOADED_SCHOOL_YEARS.includes(entry.schoolYear) &&
        todayIso <= entry.remindUntil
    ) || null
  );
}

/**
 * Liefert den aktuellen Wochenstatus (Urlaub vs. Berufsschule vs. Betrieb) und den nächsten Turnus-C-Block.
 * @param {Date} [date]
 * @param {Array<{ id: string, startDate: string, endDate: string, note: string }>} [vacations]
 */
export function getCurrentScheduleStatus(date = new Date(), vacations = cachedVacations) {
  const weekInfo = getISOWeekInfo(date);
  const todayIso = toLocalIsoDate(date);
  const todayUtcMs = parseIsoDate(todayIso)?.getTime() || Date.now();

  const currentBlock = getTurnusCBlockByWeekKey(weekInfo.weekKey);
  const currentWeekPlan = getWochenplanWeekByKey(weekInfo.weekKey);
  const isSchoolWeek = Boolean(currentBlock);

  // Auch für Wochen außerhalb 2026/2027 Urlaub & Berliner Feiertage bestimmen
  let currentWeekMeta;
  if (currentWeekPlan) {
    currentWeekMeta = getWeekDisplayMeta(currentWeekPlan, vacations);
  } else {
    const dt = parseIsoDate(todayIso);
    const dow = dt ? dt.getUTCDay() || 7 : 1;
    const monday = addDaysToIsoDate(todayIso, -(dow - 1));
    const workdays = [0, 1, 2, 3, 4].map((off) => addDaysToIsoDate(monday, off));
    currentWeekMeta = getWeekDisplayMeta(
      {
        workdays,
        holidayDates: workdays.filter((d) => isBerlinPublicHoliday(d)),
        schoolOnlyFreeDates: []
      },
      vacations
    );
  }

  const nextBlock =
    TURNUS_C_BLOCKS.find((block) => {
      if (block.weekKey === weekInfo.weekKey) return false;
      const firstSchoolDay = block.schoolDates[0] || block.startDate;
      return firstSchoolDay > todayIso;
    }) || null;

  let daysUntilNext = null;
  if (nextBlock) {
    const firstSchoolDay = nextBlock.schoolDates[0] || nextBlock.startDate;
    const nextMs = parseIsoDate(firstSchoolDay)?.getTime();
    if (nextMs !== undefined) {
      daysUntilNext = Math.max(1, Math.round((nextMs - todayUtcMs) / MS_PER_DAY));
    }
  }

  let completedDays = 0;
  for (const d of SCHOOL_DAY_SET) {
    if (d <= todayIso) completedDays += 1;
  }

  return {
    weekInfo,
    todayIso,
    isSchoolWeek,
    isFullVacationWeek: currentWeekMeta.vacationState === 'full',
    vacationState: currentWeekMeta.vacationState,
    currentWeekNote: currentWeekMeta.compactNote,
    currentWeekNoteLines: currentWeekMeta.noteLines,
    currentBlock,
    nextBlock,
    daysUntilNext,
    completedDays,
    totalDays: TOTAL_TURNUS_C_DAYS
  };
}

/**
 * Erzeugt die 5 Standardtage (Mo–Fr) einer Berichtsheft-Woche mit automatischem Tagestyp
 * (Urlaub / Berufsschule / Betrieb) und garantiert leeren Stundenfeldern.
 * @param {string} startDate
 * @param {Array<{ startDate: string, endDate: string }>} [vacations]
 */
export function buildTurnusAwareWeekDays(startDate, vacations = cachedVacations) {
  const templates = [
    { key: 'mon', label: 'Montag', offset: 0 },
    { key: 'tue', label: 'Dienstag', offset: 1 },
    { key: 'wed', label: 'Mittwoch', offset: 2 },
    { key: 'thu', label: 'Donnerstag', offset: 3 },
    { key: 'fri', label: 'Freitag', offset: 4 }
  ];

  return templates.map((tpl) => {
    const date = startDate ? addDaysToIsoDate(startDate, tpl.offset) : '';
    return {
      key: tpl.key,
      label: tpl.label,
      date,
      type: getDefaultDayTypeForDate(date, vacations),
      content: '',
      hours: '' // Stunden werden niemals vorausgefüllt
    };
  });
}

function statusClassFor(status) {
  const canonical = normalizeBerichtsheftStatus(status);
  if (canonical === 'Fertig') return 'fertig';
  if (canonical === 'Abgegeben') return 'abgegeben';
  return 'entwurf';
}

/* =========================================================================
   Interaktives Wochenplan-Modal (alle KWs + Feiertage + Urlaubs-Button)
   ========================================================================= */

/**
 * Öffnet das interaktive Wochenplan-Modal mit allen Kalenderwochen, kompakten Frei-Tagen
 * und Urlaubsverwaltung.
 * @param {{ navigate: (route: string) => void, openVacationForm?: boolean, onChanged?: () => void }} options
 */
export async function openWochenplanModal({
  navigate,
  openVacationForm = false,
  onChanged = null
} = {}) {
  const root = document.getElementById('modal-root');
  if (!root) return;

  const [activeWeeks, initialVacations, initialQuota] = await Promise.all([
    getActiveRecords(STORES.BERICHTSHEFT),
    loadVacations(),
    loadVacationQuota()
  ]);

  let vacations = initialVacations;
  let vacationQuota = initialQuota;
  const weekByKey = new Map(activeWeeks.map((w) => [w.weekKey, w]));
  const activePlanReminder = getActiveSchoolPlanReminder();
  const nextPlanReminder = getNextPendingSchoolPlanReminder();
  const previouslyFocused = document.activeElement;

  let activeFilter = 'all'; // 'all' | 'school' | 'betrieb' | 'vacation'
  let activeYearFilter = 'all'; // 'all' | '26/27' | '27/28' | '28/29'
  let vacationFormOpen = Boolean(openVacationForm);
  let quotaEditOpen = false;

  const backdrop = document.createElement('div');
  backdrop.className = 'modal-backdrop';

  const close = () => {
    document.removeEventListener('keydown', onKeyDown);
    backdrop.classList.remove('is-visible');
    window.setTimeout(() => {
      if (backdrop.parentNode === root) {
        root.innerHTML = '';
      }
      if (previouslyFocused && typeof previouslyFocused.focus === 'function') {
        previouslyFocused.focus({ preventScroll: true });
      }
    }, 160);
  };

  const onKeyDown = (event) => {
    if (event.key === 'Escape') {
      event.preventDefault();
      close();
    }
  };

  const renderModalContent = ({ scrollToCurrent = false } = {}) => {
    const status = getCurrentScheduleStatus(new Date(), vacations);
    const currentCalYear = Number(status.todayIso.slice(0, 4)) || 2026;

    const allEnrichedWeeks = WOCHENPLAN_WEEKS.map((w) => ({
      ...w,
      meta: getWeekDisplayMeta(w, vacations)
    }));

    const yearScopedWeeks =
      activeYearFilter === 'all'
        ? allEnrichedWeeks
        : allEnrichedWeeks.filter((w) => w.trainingYear === activeYearFilter);

    const schoolCount = yearScopedWeeks.filter((w) => w.isSchoolWeek).length;
    const betriebCount = yearScopedWeeks.filter(
      (w) => !w.isSchoolWeek && w.meta.vacationState !== 'full'
    ).length;
    const vacationWeekCount = yearScopedWeeks.filter((w) => w.meta.vacationState !== 'none').length;

    const filteredWeeks = yearScopedWeeks.filter((w) => {
      if (activeFilter === 'school') return w.isSchoolWeek;
      if (activeFilter === 'betrieb') return !w.isSchoolWeek && w.meta.vacationState !== 'full';
      if (activeFilter === 'vacation') return w.meta.vacationState !== 'none';
      return true;
    });

    // Urlaubstage-Zähler pro Kalenderjahr (2026–2029)
    const usedByYear = countVacationDaysByYear(vacations);
    const displayYears = new Set([...VACATION_QUOTA_YEARS, currentCalYear]);
    for (const yr of usedByYear.keys()) {
      displayYears.add(yr);
    }
    const sortedQuotaYears = [...displayYears].sort((a, b) => a - b);
    const quotaItemsHtml = sortedQuotaYears
      .map((yr) => {
        const limit = Number.isFinite(vacationQuota[yr]) ? vacationQuota[yr] : DEFAULT_ANNUAL_VACATION_DAYS;
        const used = usedByYear.get(yr) || 0;
        const left = Math.max(0, limit - used);
        const over = used > limit ? ` (+${used - limit})` : '';
        return `
          <span class="vacation-quota__pill">
            <strong>${yr}:</strong> ${used} / ${limit} · ${left} übrig${over}
          </span>
        `;
      })
      .join('');

    const rowsHtml =
      filteredWeeks.length === 0
        ? `
          <div class="empty-state" style="padding: 1.75rem 1rem;">
            <p class="empty-state__desc">
              ${
                activeFilter === 'vacation'
                  ? 'Noch kein Urlaub eingetragen. Klicke oben auf „Urlaub“, um einen Zeitraum hinzuzufügen.'
                  : 'Keine Kalenderwochen in diesem Filter.'
              }
            </p>
          </div>
        `
        : filteredWeeks
            .map((weekEntry) => {
              const existing = weekByKey.get(weekEntry.weekKey) || null;
              const isCurrent = weekEntry.weekKey === status.weekInfo.weekKey;
              const isPast = weekEntry.endDate < status.todayIso && !isCurrent;
              const { vacationState, noteLines } = weekEntry.meta;

              let typeBadgeHtml = '';
              if (vacationState === 'full') {
                typeBadgeHtml = '<span class="wochenplan-badge wochenplan-badge--vacation">Urlaub</span>';
              } else if (weekEntry.isSchoolWeek) {
                typeBadgeHtml = `
                  <span class="wochenplan-badge wochenplan-badge--school">Berufsschule</span>
                  <span class="blockplan-row__num">Block ${weekEntry.blockNumber}</span>
                `;
              } else {
                typeBadgeHtml = '<span class="wochenplan-badge wochenplan-badge--betrieb">Betrieb</span>';
              }

              const partialVacBadgeHtml =
                vacationState === 'partial'
                  ? '<span class="wochenplan-badge wochenplan-badge--vacation">Urlaub</span>'
                  : '';

              const actionHtml = existing
                ? `
                  <span class="status-badge status-badge--${statusClassFor(existing.status)}">
                    <span class="status-badge__dot" aria-hidden="true"></span>
                    <span>${escapeHtml(normalizeBerichtsheftStatus(existing.status))}</span>
                  </span>
                  <button type="button" class="btn btn--secondary btn--sm" data-block-open="${escapeHtml(existing.id)}">
                    Öffnen
                  </button>
                `
                : `
                  <button type="button" class="btn btn--primary btn--sm" data-block-create="${escapeHtml(weekEntry.weekKey)}">
                    ${ICONS.plus}
                    <span>Anlegen</span>
                  </button>
                `;

              const rowClasses = [
                'blockplan-row',
                isCurrent ? 'is-current' : '',
                isPast ? 'is-past' : '',
                vacationState === 'full' ? 'is-vacation' : '',
                weekEntry.isSchoolWeek && vacationState !== 'full' ? 'is-school' : ''
              ]
                .filter(Boolean)
                .join(' ');

              const notesHtml =
                noteLines.length > 0
                  ? `
                    <div class="blockplan-row__notes">
                      ${noteLines
                        .map((line) => `<p class="blockplan-row__note">${escapeHtml(line)}</p>`)
                        .join('')}
                    </div>
                  `
                  : '';

              return `
                <article class="${rowClasses}" data-week-row="${escapeHtml(weekEntry.weekKey)}">
                  <div class="blockplan-row__info">
                    <div class="blockplan-row__top">
                      <span class="blockplan-row__kw">KW ${weekEntry.week} / ${weekEntry.year}</span>
                      ${typeBadgeHtml}
                      ${partialVacBadgeHtml}
                      ${isCurrent ? '<span class="current-week-tag">Aktuelle KW</span>' : ''}
                    </div>
                    <p class="blockplan-row__dates">
                      ${escapeHtml(formatShortDateDE(weekEntry.displayStartDate))} – ${escapeHtml(formatShortDateDE(weekEntry.endDate))}
                    </p>
                    ${notesHtml}
                  </div>
                  <div class="blockplan-row__actions">
                    ${actionHtml}
                  </div>
                </article>
              `;
            })
            .join('');

    const vacationChipsHtml =
      vacations.length > 0
        ? `
          <div class="vacation-chips" aria-label="Eingetragener Urlaub">
            ${vacations
              .map((v) => {
                const days = countVacationWorkdays(v.startDate, v.endDate);
                const rangeLabel =
                  v.startDate === v.endDate
                    ? formatShortDateDE(v.startDate)
                    : `${formatShortDateDE(v.startDate)} – ${formatShortDateDE(v.endDate)}`;
                const daySuffix = days > 0 ? ` · ${pluralizeDE(days, 'Tag', 'Tage')}` : '';
                const noteSuffix = v.note ? ` · ${v.note}` : '';
                return `
                  <span class="vacation-chip">
                    <span class="vacation-chip__text">${escapeHtml(`${rangeLabel}${daySuffix}${noteSuffix}`)}</span>
                    <button
                      type="button"
                      class="vacation-chip__remove"
                      data-remove-vacation="${escapeHtml(v.id)}"
                      aria-label="Urlaub ${escapeHtml(rangeLabel)} entfernen"
                      title="Urlaub entfernen"
                    >×</button>
                  </span>
                `;
              })
              .join('')}
          </div>
        `
        : '';

    const vacationFormHtml = vacationFormOpen
      ? `
        <form class="vacation-panel" id="form-wochenplan-vacation">
          <div class="vacation-panel__header">
            <span class="vacation-panel__title">Urlaub eintragen</span>
            <button
              type="button"
              class="vacation-panel__close"
              data-toggle-vacation-form
              aria-label="Formular schließen"
              title="Schließen"
            >×</button>
          </div>
          <div class="vacation-panel__grid">
            <div class="form-field vacation-panel__field">
              <label class="form-label" for="vac-start">Von</label>
              <input type="date" id="vac-start" class="form-control form-control--sm" required>
            </div>
            <div class="form-field vacation-panel__field">
              <label class="form-label" for="vac-end">Bis</label>
              <input type="date" id="vac-end" class="form-control form-control--sm" required>
            </div>
            <div class="form-field vacation-panel__field vacation-panel__field--note">
              <label class="form-label" for="vac-note">Notiz (optional)</label>
              <input
                type="text"
                id="vac-note"
                class="form-control form-control--sm"
                placeholder="z. B. Sommerurlaub"
                maxlength="40"
              >
            </div>
            <div class="vacation-panel__submit">
              <button type="submit" class="btn btn--primary btn--sm">Speichern</button>
            </div>
          </div>
        </form>
      `
      : '';

    const specialDatesHtml = [
      ...SCHOOL_SPECIAL_DATES,
      ...(nextPlanReminder
        ? [
            {
              label: `Nächste Plan-Erinnerung (${nextPlanReminder.schoolYear})`,
              value: `${formatShortDateDE(nextPlanReminder.remindFrom)} – ${formatShortDateDE(nextPlanReminder.remindUntil)}`
            }
          ]
        : [])
    ]
      .map(
        (item) => `
        <div class="blockplan-milestone">
          <span class="blockplan-milestone__label">${escapeHtml(item.label)}</span>
          <span class="blockplan-milestone__value">${escapeHtml(item.value)}</span>
        </div>
      `
      )
      .join('');

    const modalPlanReminderHtml = activePlanReminder
      ? `
        <div class="reminder-banner" role="status" style="margin-bottom: 1rem;">
          <div class="reminder-banner__content">
            <span class="reminder-banner__icon">${ICONS.bell}</span>
            <div>
              <h3 class="reminder-banner__title">
                Neuer Wochenplan für ${escapeHtml(activePlanReminder.schoolYear)} fällig
              </h3>
              <p class="reminder-banner__text">
                Sommerferienende: ${escapeHtml(formatShortDateDE(activePlanReminder.summerBreakEnd))}
                (Schulbeginn: ${escapeHtml(formatShortDateDE(activePlanReminder.schoolStart))}).
                Sobald wir den neuen OSZ-IMT-Plan eingepflegt haben, wird dieser Hinweis entfernt.
              </p>
            </div>
          </div>
        </div>
      `
      : '';

    backdrop.innerHTML = `
      <div class="modal-dialog modal-dialog--blockplan" role="dialog" aria-modal="true" aria-labelledby="blockplan-title">
        <div class="preview-modal__header">
          <div class="preview-modal__meta">
            <h2 id="blockplan-title" class="modal-dialog__title">
              Wochenplan
            </h2>
            <p class="preview-modal__subtitle">
              ${SCHOOL_YEAR_LABEL} · ${WOCHENPLAN_WEEKS.length} Wochen
            </p>
          </div>
          <div class="wochenplan-header-actions">
            <button
              type="button"
              class="btn ${vacationFormOpen ? 'btn--primary' : 'btn--secondary'} btn--sm"
              data-toggle-vacation-form
            >
              ${ICONS.plus}
              <span>Urlaub</span>
            </button>
            <button type="button" class="btn btn--ghost btn--sm" data-blockplan-close>Schließen</button>
          </div>
        </div>

        <div class="vacation-quota-bar" aria-label="Urlaubstage-Übersicht">
          <div class="vacation-quota-bar__pills">
            ${quotaItemsHtml}
          </div>
          ${
            quotaEditOpen
              ? `
                <form class="vacation-quota-inline vacation-quota-inline--multi" id="form-vacation-quota">
                  ${VACATION_QUOTA_YEARS.map(
                    (yr) => `
                      <label class="vacation-quota-year-field">
                        <span>${yr}</span>
                        <input
                          type="number"
                          class="form-control form-control--sm vacation-quota-inline__input"
                          data-quota-year="${yr}"
                          min="0"
                          max="60"
                          value="${vacationQuota[yr] ?? DEFAULT_ANNUAL_VACATION_DAYS}"
                          aria-label="Urlaubstage ${yr}"
                          required
                        >
                      </label>
                    `
                  ).join('')}
                  <button type="submit" class="btn btn--primary btn--sm">OK</button>
                  <button type="button" class="vacation-panel__close" data-edit-vacation-quota aria-label="Abbrechen">×</button>
                </form>
              `
              : `
                <button
                  type="button"
                  class="vacation-quota-bar__edit"
                  data-edit-vacation-quota
                  title="Urlaubstage pro Jahr anpassen"
                >
                  Anpassen ✎
                </button>
              `
          }
        </div>

        ${vacationFormHtml}
        ${vacationChipsHtml}

        <div class="wochenplan-filters-wrap">
          <div class="wochenplan-filters" role="tablist" aria-label="Wochenplan filtern">
            <button
              type="button"
              class="wochenplan-filter-btn ${activeFilter === 'all' ? 'is-active' : ''}"
              data-wp-filter="all"
              role="tab"
              aria-selected="${activeFilter === 'all' ? 'true' : 'false'}"
            >
              Alle (${yearScopedWeeks.length})
            </button>
            <button
              type="button"
              class="wochenplan-filter-btn ${activeFilter === 'school' ? 'is-active' : ''}"
              data-wp-filter="school"
              role="tab"
              aria-selected="${activeFilter === 'school' ? 'true' : 'false'}"
            >
              Berufsschule (${schoolCount})
            </button>
            <button
              type="button"
              class="wochenplan-filter-btn ${activeFilter === 'betrieb' ? 'is-active' : ''}"
              data-wp-filter="betrieb"
              role="tab"
              aria-selected="${activeFilter === 'betrieb' ? 'true' : 'false'}"
            >
              Betrieb (${betriebCount})
            </button>
            <button
              type="button"
              class="wochenplan-filter-btn ${activeFilter === 'vacation' ? 'is-active' : ''}"
              data-wp-filter="vacation"
              role="tab"
              aria-selected="${activeFilter === 'vacation' ? 'true' : 'false'}"
            >
              Urlaub (${vacationWeekCount})
            </button>
          </div>

          <div class="wochenplan-year-filters" role="group" aria-label="Ausbildungsjahr">
            ${['all', '26/27', '27/28', '28/29']
              .map(
                (yr) => `
                  <button
                    type="button"
                    class="wochenplan-filter-btn wochenplan-filter-btn--year ${activeYearFilter === yr ? 'is-active' : ''}"
                    data-wp-year="${yr}"
                  >
                    ${yr === 'all' ? 'Alle Jahre' : yr}
                  </button>
                `
              )
              .join('')}
          </div>
        </div>

        <div class="blockplan-body" id="wochenplan-scroll-body">
          ${modalPlanReminderHtml}
          <div class="blockplan-list">
            ${rowsHtml}
          </div>

          <section class="blockplan-milestones" aria-label="Wichtige Termine">
            <h3 class="section-caption">Eckdaten</h3>
            <div class="blockplan-milestones__grid">
              ${specialDatesHtml}
            </div>
          </section>
        </div>
      </div>
    `;

    // Jahresurlaub-Inline-Formular binden
    const quotaForm = backdrop.querySelector('#form-vacation-quota');
    if (quotaForm) {
      const firstInput = quotaForm.querySelector('[data-quota-year]');
      if (firstInput) requestAnimationFrame(() => { firstInput.focus(); firstInput.select(); });
      quotaForm.addEventListener('submit', async (ev) => {
        ev.preventDefault();
        const nextQuotas = {};
        for (const inp of quotaForm.querySelectorAll('[data-quota-year]')) {
          const yr = Number(inp.dataset.quotaYear);
          const num = Number(inp.value);
          if (!Number.isFinite(num) || num < 0 || num > 60) {
            showToast('Bitte pro Jahr eine Zahl zwischen 0 und 60 angeben', { tone: 'warning' });
            return;
          }
          nextQuotas[yr] = num;
        }
        vacationQuota = await saveVacationQuota(nextQuotas);
        quotaEditOpen = false;
        renderModalContent({ scrollToCurrent: false });
        showToast('Urlaubskontingent pro Jahr gespeichert', { tone: 'success' });
      });
    }

    // Urlaub-Formular Events binden
    const vacForm = backdrop.querySelector('#form-wochenplan-vacation');
    if (vacForm) {
      const startInput = vacForm.querySelector('#vac-start');
      const endInput = vacForm.querySelector('#vac-end');
      const noteInput = vacForm.querySelector('#vac-note');

      if (startInput && endInput) {
        startInput.addEventListener('change', () => {
          if (startInput.value && (!endInput.value || endInput.value < startInput.value)) {
            endInput.value = startInput.value;
          }
          endInput.min = startInput.value || '';
        });
      }

      vacForm.addEventListener('submit', async (ev) => {
        ev.preventDefault();
        const startDate = startInput?.value || '';
        const endDate = endInput?.value || '';
        const note = noteInput?.value || '';

        if (!startDate || !endDate) {
          showToast('Bitte Start- und Enddatum angeben.', { tone: 'warning' });
          return;
        }
        if (endDate < startDate) {
          showToast('Das Enddatum darf nicht vor dem Startdatum liegen.', { tone: 'warning' });
          return;
        }

        try {
          vacations = await addVacation({ startDate, endDate, note });
          vacationFormOpen = false;
          renderModalContent({ scrollToCurrent: false });

          // Zu der ersten betroffenen Woche scrollen, falls sichtbar
          const firstInfo = getISOWeekFromDateString(startDate);
          if (firstInfo) {
            const targetRow = backdrop.querySelector(`[data-week-row="${firstInfo.weekKey}"]`);
            if (targetRow) {
              targetRow.scrollIntoView({ behavior: 'smooth', block: 'center' });
            }
          }

          showToast(
            `Urlaub (${formatShortDateDE(startDate)}${startDate !== endDate ? ` – ${formatShortDateDE(endDate)}` : ''}) übernommen.`,
            { tone: 'success' }
          );
          if (typeof onChanged === 'function') {
            onChanged();
          }
        } catch (err) {
          console.error('[Wochenplan] Urlaub speichern fehlgeschlagen:', err);
          showToast('Urlaub konnte nicht gespeichert werden.', { tone: 'danger' });
        }
      });

      if (startInput && vacationFormOpen) {
        requestAnimationFrame(() => startInput.focus());
      }
    }

    if (scrollToCurrent) {
      requestAnimationFrame(() => {
        const currentRow = backdrop.querySelector('.blockplan-row.is-current');
        if (currentRow) {
          currentRow.scrollIntoView({ behavior: 'instant', block: 'center' });
        }
      });
    }
  };

  renderModalContent({ scrollToCurrent: !vacationFormOpen });

  root.innerHTML = '';
  root.appendChild(backdrop);

  requestAnimationFrame(() => {
    backdrop.classList.add('is-visible');
    if (vacationFormOpen) {
      const startEl = backdrop.querySelector('#vac-start');
      if (startEl) startEl.focus({ preventScroll: true });
    } else {
      const closeBtn = backdrop.querySelector('[data-blockplan-close]');
      if (closeBtn) closeBtn.focus({ preventScroll: true });
    }
  });

  document.addEventListener('keydown', onKeyDown);

  backdrop.addEventListener('click', async (event) => {
    if (event.target === backdrop || event.target.closest('[data-blockplan-close]')) {
      close();
      return;
    }

    const toggleVacBtn = event.target.closest('[data-toggle-vacation-form]');
    if (toggleVacBtn) {
      vacationFormOpen = !vacationFormOpen;
      renderModalContent({ scrollToCurrent: false });
      return;
    }

    const removeVacBtn = event.target.closest('[data-remove-vacation]');
    if (removeVacBtn) {
      const vacId = removeVacBtn.dataset.removeVacation;
      if (!vacId) return;
      try {
        vacations = await removeVacation(vacId);
        renderModalContent({ scrollToCurrent: false });
        showToast('Urlaub entfernt.', { tone: 'info' });
        if (typeof onChanged === 'function') {
          onChanged();
        }
      } catch (err) {
        console.error('[Wochenplan] Urlaub entfernen fehlgeschlagen:', err);
        showToast('Urlaub konnte nicht entfernt werden.', { tone: 'danger' });
      }
      return;
    }

    const editQuotaBtn = event.target.closest('[data-edit-vacation-quota]');
    if (editQuotaBtn) {
      quotaEditOpen = !quotaEditOpen;
      renderModalContent({ scrollToCurrent: false });
      return;
    }

    const yearBtn = event.target.closest('[data-wp-year]');
    if (yearBtn) {
      const nextYr = yearBtn.dataset.wpYear || 'all';
      if (nextYr !== activeYearFilter) {
        activeYearFilter = nextYr;
        renderModalContent({ scrollToCurrent: false });
      }
      return;
    }

    const filterBtn = event.target.closest('[data-wp-filter]');
    if (filterBtn) {
      const nextFilter = filterBtn.dataset.wpFilter || 'all';
      if (nextFilter !== activeFilter) {
        activeFilter = nextFilter;
        renderModalContent({ scrollToCurrent: false });
      }
      return;
    }

    const openBtn = event.target.closest('[data-block-open]');
    if (openBtn) {
      const id = openBtn.dataset.blockOpen;
      close();
      if (id && navigate) {
        navigate(`berichtsheft/${id}`);
      }
      return;
    }

    const createBtn = event.target.closest('[data-block-create]');
    if (createBtn) {
      const wk = createBtn.dataset.blockCreate;
      const weekEntry = getWochenplanWeekByKey(wk);
      if (!weekEntry) return;

      createBtn.disabled = true;
      try {
        const created = await saveRecord(STORES.BERICHTSHEFT, {
          year: weekEntry.year,
          week: weekEntry.week,
          weekKey: weekEntry.weekKey,
          title: `KW ${weekEntry.week} / ${weekEntry.year}`,
          startDate: weekEntry.startDate,
          endDate: weekEntry.endDate,
          status: 'Entwurf',
          days: buildTurnusAwareWeekDays(weekEntry.startDate, vacations)
        });
        const meta = getWeekDisplayMeta(weekEntry, vacations);
        const kindLabel =
          meta.vacationState === 'full'
            ? 'Urlaub'
            : weekEntry.isSchoolWeek
              ? 'Berufsschule'
              : 'Betrieb';
        close();
        showToast(`KW ${weekEntry.week} / ${weekEntry.year} (${kindLabel}) angelegt.`, {
          tone: 'success'
        });
        if (navigate) {
          navigate(`berichtsheft/${created.id}`);
        }
      } catch (err) {
        console.error('[Wochenplan] Woche anlegen fehlgeschlagen:', err);
        showToast('Woche konnte nicht angelegt werden.', { tone: 'danger' });
        createBtn.disabled = false;
      }
    }
  });
}

// Abwärtskompatibler Alias
export const openBlockplanModal = openWochenplanModal;
