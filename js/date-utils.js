/**
 * Datums-, Kalenderwochen- und Papierkorb-Hilfsfunktionen für den FISI-Organizer.
 */

export const MS_PER_DAY = 24 * 60 * 60 * 1000;
export const TRASH_RETENTION_DAYS = 14;

/**
 * Berechnet die ISO-8601-Kalenderwoche (Montag als Wochenanfang).
 * @param {Date} [date]
 * @returns {{ isoYear: number, week: number, weekKey: string, label: string }}
 */
export function getISOWeekInfo(date = new Date()) {
  const utc = new Date(Date.UTC(date.getFullYear(), date.getMonth(), date.getDate()));
  const dayNum = utc.getUTCDay() || 7;
  utc.setUTCDate(utc.getUTCDate() + 4 - dayNum);
  const yearStart = new Date(Date.UTC(utc.getUTCFullYear(), 0, 1));
  const week = Math.ceil(((utc - yearStart) / MS_PER_DAY + 1) / 7);
  const isoYear = utc.getUTCFullYear();
  const weekKey = `${isoYear}-W${String(week).padStart(2, '0')}`;

  return {
    isoYear,
    week,
    weekKey,
    label: `KW ${week}`
  };
}

/**
 * Formatiert ein UTC-Datum als YYYY-MM-DD.
 * @param {Date} utcDate
 * @returns {string}
 */
function toIsoDateUTC(utcDate) {
  const y = utcDate.getUTCFullYear();
  const m = String(utcDate.getUTCMonth() + 1).padStart(2, '0');
  const d = String(utcDate.getUTCDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

/**
 * Parst ein lokales/ISO-Datum YYYY-MM-DD in ein UTC-Date-Objekt (Mitternacht UTC).
 * @param {string} isoDateStr
 * @returns {Date | null}
 */
export function parseIsoDate(isoDateStr) {
  if (!isoDateStr || typeof isoDateStr !== 'string') return null;
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(isoDateStr.trim());
  if (!match) return null;
  const y = Number(match[1]);
  const m = Number(match[2]);
  const d = Number(match[3]);
  const date = new Date(Date.UTC(y, m - 1, d));
  if (
    date.getUTCFullYear() !== y ||
    date.getUTCMonth() !== m - 1 ||
    date.getUTCDate() !== d
  ) {
    return null;
  }
  return date;
}

/**
 * Addiert Tage zu einem YYYY-MM-DD-String.
 * @param {string} isoDateStr
 * @param {number} days
 * @returns {string}
 */
export function addDaysToIsoDate(isoDateStr, days) {
  const base = parseIsoDate(isoDateStr);
  if (!base) return isoDateStr;
  base.setUTCDate(base.getUTCDate() + days);
  return toIsoDateUTC(base);
}

/**
 * Ermittelt die Anzahl der ISO-Kalenderwochen (52 oder 53) eines Jahres.
 * @param {number} isoYear
 * @returns {number}
 */
export function getISOWeeksInYear(isoYear) {
  const dec28 = new Date(Date.UTC(isoYear, 11, 28));
  return getISOWeekInfo(new Date(dec28.getUTCFullYear(), dec28.getUTCMonth(), dec28.getUTCDate())).week;
}

/**
 * Berechnet Montag (startDate) und Freitag (endDate) für eine ISO-Kalenderwoche.
 * @param {number} isoYear
 * @param {number} week
 * @returns {{ startDate: string, endDate: string, saturdayDate: string, weekKey: string }}
 */
export function getWeekDateRange(isoYear, week) {
  const jan4 = new Date(Date.UTC(isoYear, 0, 4));
  const jan4Day = jan4.getUTCDay() || 7;
  const mondayWeek1 = new Date(jan4);
  mondayWeek1.setUTCDate(jan4.getUTCDate() - (jan4Day - 1));

  const monday = new Date(mondayWeek1);
  monday.setUTCDate(mondayWeek1.getUTCDate() + (week - 1) * 7);

  const friday = new Date(monday);
  friday.setUTCDate(monday.getUTCDate() + 4);

  const saturday = new Date(monday);
  saturday.setUTCDate(monday.getUTCDate() + 5);

  return {
    startDate: toIsoDateUTC(monday),
    endDate: toIsoDateUTC(friday),
    saturdayDate: toIsoDateUTC(saturday),
    weekKey: `${isoYear}-W${String(week).padStart(2, '0')}`
  };
}

/**
 * Berechnet ISO-Kalenderwoche aus einem YYYY-MM-DD-String.
 * @param {string} isoDateStr
 * @returns {{ isoYear: number, week: number, weekKey: string, label: string } | null}
 */
export function getISOWeekFromDateString(isoDateStr) {
  const parsed = parseIsoDate(isoDateStr);
  if (!parsed) return null;
  const localProxy = new Date(parsed.getUTCFullYear(), parsed.getUTCMonth(), parsed.getUTCDate());
  return getISOWeekInfo(localProxy);
}

/**
 * Formatiert ein YYYY-MM-DD-Datum im kurzen deutschen Format (DD.MM.YYYY).
 * @param {string} isoDateStr
 * @returns {string}
 */
export function formatShortDateDE(isoDateStr) {
  const parsed = parseIsoDate(isoDateStr);
  if (!parsed) return isoDateStr || '–';
  const d = String(parsed.getUTCDate()).padStart(2, '0');
  const m = String(parsed.getUTCMonth() + 1).padStart(2, '0');
  const y = parsed.getUTCFullYear();
  return `${d}.${m}.${y}`;
}

/**
 * Prüft, ob das gegebene Datum im Erinnerungszeitraum Donnerstag bis Sonntag liegt.
 * @param {Date} [date]
 * @returns {boolean}
 */
export function isReminderDay(date = new Date()) {
  const day = date.getDay(); // 0 = So, 4 = Do, 5 = Fr, 6 = Sa
  return day === 4 || day === 5 || day === 6 || day === 0;
}

/**
 * Prüft, ob ein Berichtsheft-Status noch als „Entwurf“ gilt.
 * @param {string | undefined | null} status
 * @returns {boolean}
 */
export function isDraftStatus(status) {
  if (!status) return true;
  const normalized = String(status).trim().toLowerCase();
  return normalized === 'draft' || normalized === 'entwurf';
}

/**
 * Normalisiert beliebige Status-Werte auf die kanonischen Berichtsheft-Statuswerte.
 * @param {string | undefined | null} status
 * @returns {'Entwurf' | 'Fertig' | 'Abgegeben'}
 */
export function normalizeBerichtsheftStatus(status) {
  const normalized = String(status || '').trim().toLowerCase();
  if (normalized === 'fertig' || normalized === 'completed' || normalized === 'abgeschlossen') {
    return 'Fertig';
  }
  if (normalized === 'abgegeben' || normalized === 'approved' || normalized === 'freigegeben') {
    return 'Abgegeben';
  }
  return 'Entwurf';
}

/**
 * Ermittelt, ob der Erinnerungs-Banner auf der Startseite angezeigt werden soll.
 * Aktiv ab Donnerstag bis Sonntag, falls für die aktuelle KW kein Eintrag existiert
 * oder der Status noch auf „Entwurf“ steht.
 * @param {object | null | undefined} currentWeekEntry
 * @param {Date} [date]
 * @returns {{ show: boolean, reason: 'missing' | 'draft' | null, weekInfo: ReturnType<typeof getISOWeekInfo> }}
 */
export function getBerichtsheftReminderState(currentWeekEntry, date = new Date()) {
  const weekInfo = getISOWeekInfo(date);

  if (!isReminderDay(date)) {
    return { show: false, reason: null, weekInfo };
  }

  if (!currentWeekEntry) {
    return { show: true, reason: 'missing', weekInfo };
  }

  if (isDraftStatus(currentWeekEntry.status)) {
    return { show: true, reason: 'draft', weekInfo };
  }

  return { show: false, reason: null, weekInfo };
}

/**
 * Formatiert den Wochenstatus des Berichtshefts für die Startseiten-Kachel.
 * @param {object | null | undefined} entry
 * @param {string} weekLabel
 * @returns {{ text: string, tone: 'muted' | 'warning' | 'success' | 'accent' }}
 */
export function formatBerichtsheftStatus(entry, weekLabel) {
  if (!entry) {
    return { text: `${weekLabel}: Kein Eintrag`, tone: 'muted' };
  }

  const canonical = normalizeBerichtsheftStatus(entry.status);
  if (canonical === 'Entwurf') {
    return { text: `${weekLabel}: Entwurf`, tone: 'warning' };
  }
  if (canonical === 'Fertig') {
    return { text: `${weekLabel}: Fertig`, tone: 'accent' };
  }
  return { text: `${weekLabel}: Abgegeben`, tone: 'success' };
}

/**
 * Konvertiert einen ISO-String oder numerischen Zeitstempel sicher in Millisekunden.
 * @param {string | number | Date | null | undefined} value
 * @returns {number | null}
 */
export function toTimestampMs(value) {
  if (value === null || value === undefined) return null;
  if (typeof value === 'number') {
    return Number.isFinite(value) ? value : null;
  }
  if (value instanceof Date) {
    const ms = value.getTime();
    return Number.isFinite(ms) ? ms : null;
  }
  const parsed = Date.parse(String(value));
  return Number.isFinite(parsed) ? parsed : null;
}

/**
 * Berechnet verbleibende Tage bis zur automatischen endgültigen Löschung.
 * @param {string | number} deletedAt
 * @param {number} [retentionDays]
 * @param {number} [nowMs]
 * @returns {number}
 */
export function getRemainingTrashDays(deletedAt, retentionDays = TRASH_RETENTION_DAYS, nowMs = Date.now()) {
  const deletedMs = toTimestampMs(deletedAt);
  if (deletedMs === null) return retentionDays;
  const expiresAt = deletedMs + retentionDays * MS_PER_DAY;
  const remaining = expiresAt - nowMs;
  return Math.max(0, Math.ceil(remaining / MS_PER_DAY));
}

/**
 * Formatiert ein Datum inkl. Uhrzeit im deutschen Format.
 * @param {string | number | Date} value
 * @returns {string}
 */
export function formatDateTimeDE(value) {
  const ms = toTimestampMs(value);
  if (ms === null) return 'Unbekannt';
  return new Intl.DateTimeFormat('de-DE', {
    day: '2-digit',
    month: '2-digit',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit'
  }).format(new Date(ms));
}

/**
 * Formatiert nur die Uhrzeit (HH:MM:SS) für Auto-Save-Hinweise.
 * @param {string | number | Date} value
 * @returns {string}
 */
export function formatTimeDE(value) {
  const ms = toTimestampMs(value);
  if (ms === null) return '';
  return new Intl.DateTimeFormat('de-DE', {
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit'
  }).format(new Date(ms));
}

/**
 * Formatiert den deutschen Wochentag + langes Datum für die Begrüßung auf der Startseite.
 * @param {Date} [date]
 * @returns {string}
 */
export function formatFullDateDE(date = new Date()) {
  return new Intl.DateTimeFormat('de-DE', {
    weekday: 'long',
    day: '2-digit',
    month: 'long',
    year: 'numeric'
  }).format(date);
}

/**
 * Erzeugt ein dateinamensicheres Datum (YYYY-MM-DD) für lokale Backups.
 * @param {Date} [date]
 * @returns {string}
 */
export function formatBackupDateSlug(date = new Date()) {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, '0');
  const d = String(date.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

/**
 * Gibt korrekte Singular-/Plural-Bezeichnung im Deutschen zurück.
 * @param {number} count
 * @param {string} singular
 * @param {string} plural
 * @returns {string}
 */
export function pluralizeDE(count, singular, plural) {
  return `${count} ${count === 1 ? singular : plural}`;
}
