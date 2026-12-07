/**
 * Echte clientseitige Google-Drive-Live-Synchronisation für ALLE Bereiche
 * & wöchentliche automatische Komplett-Backups (Phase 5 · Desktop-Version).
 * - Google Identity Services (OAuth 2.0 Token Client) mit Scopes "drive.file" & "calendar.readonly"
 * - Google Drive REST API v3 (komplett ohne eigenen Server, lauffähig auf GitHub Pages)
 * - Sichtbare Ordnerstruktur auf Google Drive:
 *     FISI-Organizer/
 *       ├── berichtsheft.json  (Berichtsheft-Wochen inkl. Papierkorb-Status)
 *       ├── unterlagen.json    (Unterlagen-Ordner, Notizen & Datei-Metadaten)
 *       ├── anleitungen.json   (Anleitungen-Ordner, Notizen & Datei-Metadaten)
 *       ├── tabellen.json      (Team-Links & eigene Tabellen inkl. Papierkorb-Status)
 *       ├── glossar.json       (Glossar-Einträge inkl. Papierkorb-Status)
 *       ├── einstellungen.json (Schnellnotizen, Urlaube, Quiz-Modus & Kalender-Auswahl)
 *       ├── Dateien/           (Dateien aus Unterlagen & Anleitungen, <= 25 MB offline, > 25 MB On-Demand)
 *       └── _Backups/          (wöchentliches Komplett-Backup aller Bereiche, letzte 4 Versionen behalten)
 */

import {
  STORES,
  applySyncedRecords,
  exportBackup,
  getAllRecords,
  getRecord,
  getSetting,
  nowIso,
  setSetting,
  subscribeDBChanges
} from './db.js';
import {
  MS_PER_DAY,
  TRASH_RETENTION_DAYS,
  addDaysToIsoDate,
  formatBackupDateSlug,
  toTimestampMs
} from './date-utils.js';
import { isLargeDriveFile } from './media-utils.js';

const GIS_SCRIPT_URL = 'https://accounts.google.com/gsi/client';
const DRIVE_API_BASE = 'https://www.googleapis.com/drive/v3';
const DRIVE_UPLOAD_BASE = 'https://www.googleapis.com/upload/drive/v3';
const CALENDAR_API_BASE = 'https://www.googleapis.com/calendar/v3';
export const DRIVE_SCOPE = 'https://www.googleapis.com/auth/drive.file';
export const CALENDAR_SCOPE = 'https://www.googleapis.com/auth/calendar.readonly';
export const CALENDAR_EVENTS_SCOPE = 'https://www.googleapis.com/auth/calendar.events';
export const GOOGLE_OAUTH_SCOPES = `${DRIVE_SCOPE} ${CALENDAR_SCOPE} ${CALENDAR_EVENTS_SCOPE}`;

const ROOT_FOLDER_NAME = 'FISI-Organizer';
const FILES_SUBFOLDER_NAME = 'Dateien';
const BACKUPS_SUBFOLDER_NAME = '_Backups';
const SETTINGS_JSON_FILENAME = 'einstellungen.json';

const SYNCED_DATA_STORES = Object.freeze([
  { storeName: STORES.BERICHTSHEFT, fileName: 'berichtsheft.json', hasFiles: false, hasAttachments: false },
  { storeName: STORES.UNTERLAGEN, fileName: 'unterlagen.json', hasFiles: true, hasAttachments: false },
  { storeName: STORES.HAUSAUFGABEN, fileName: 'hausaufgaben.json', hasFiles: false, hasAttachments: true },
  { storeName: STORES.ANLEITUNGEN, fileName: 'anleitungen.json', hasFiles: true, hasAttachments: false },
  { storeName: STORES.EXCEL, fileName: 'tabellen.json', hasFiles: false, hasAttachments: false },
  { storeName: STORES.FREMDWOERTER, fileName: 'glossar.json', hasFiles: false, hasAttachments: false }
]);

const SYNCED_STORE_SET = new Set(SYNCED_DATA_STORES.map((entry) => entry.storeName));

// Nur nutzerbezogene Einstellungen synchronisieren – niemals OAuth-Tokens oder gerätespezifische Caches
const SYNCED_SETTING_KEYS = new Set([
  'berichtsheftQuickNotes',
  'berichtsheftSnippets',
  'wochenplanVacations',
  'wochenplanVacationQuota',
  'examDates',
  'schoolGrades',
  'smartCalendarSeries',
  'quizModeEnabled',
  'googleCalendarId',
  'googleCalendarName',
  'googleTokenWorkerUrl',
  'googleTokenWorkerSecret',
  'gedankenState',
  'calendarEventChecks',
  'calendarBirthdays'
]);

const AUTO_SYNC_DEBOUNCE_MS = 2000;
const VISIBILITY_SYNC_MIN_GAP_MS = 20_000;
const PERIODIC_BACKGROUND_SYNC_MS = 2 * 60 * 1000; // Alle 2 Minuten automatisch im Hintergrund
const WEEKLY_BACKUP_INTERVAL_MS = 7 * MS_PER_DAY;
const MAX_WEEKLY_BACKUPS = 4;
const MAX_CALENDAR_EVENTS = 250;

const SETTING_KEYS = Object.freeze({
  CLIENT_ID: 'googleClientId',
  CONNECTED: 'googleDriveConnected',
  USER_EMAIL: 'googleDriveUserEmail',
  FOLDER_IDS: 'googleDriveFolderIds',
  LAST_SYNC_AT: 'googleDriveLastSyncAt',
  LAST_BACKUP_AT: 'googleDriveLastBackupAt',
  ACCESS_TOKEN: 'googleDriveAccessToken',
  TOKEN_EXPIRES_AT: 'googleDriveTokenExpiresAt',
  CALENDAR_ID: 'googleCalendarId',
  CALENDAR_NAME: 'googleCalendarName',
  CALENDAR_LIST: 'googleCalendarList',
  CALENDAR_EVENTS: 'googleCalendarEvents',
  CALENDAR_LAST_SYNC_AT: 'googleCalendarLastSyncAt',
  TOKEN_WORKER_URL: 'googleTokenWorkerUrl',
  TOKEN_WORKER_SECRET: 'googleTokenWorkerSecret'
});

class DriveAuthError extends Error {
  constructor(message) {
    super(message);
    this.name = 'DriveAuthError';
  }
}

let gisLoadPromise = null;
let inFlightTokenPromise = null;
let accessToken = null;
let tokenExpiresAt = 0;
let initialized = false;
let syncInProgress = false;
let pendingSyncAfterCurrent = false;
let autoSyncTimer = null;

const statusListeners = new Set();
const remoteChangeListeners = new Set();

export const DEFAULT_GOOGLE_CLIENT_ID =
  '637137191624-ipbk2tjbc9kjqla01j3bmtt666av87t9.apps.googleusercontent.com';

const state = {
  status: 'disconnected', // disconnected | connecting | connected | syncing | synced | offline | auth-required | error
  connected: false,
  clientId: DEFAULT_GOOGLE_CLIENT_ID,
  userEmail: null,
  lastSyncAt: null,
  lastBackupAt: null,
  errorMessage: null,
  calendarId: 'primary',
  calendarName: 'Hauptkalender',
  calendars: [],
  calendarEvents: [],
  calendarLastSyncAt: null,
  calendarError: null,
  tokenWorkerUrl: '',
  tokenWorkerSecret: ''
};

function emitStatus() {
  const snapshot = getDriveState();
  for (const listener of statusListeners) {
    try {
      listener(snapshot);
    } catch (err) {
      console.error('[Drive] Status-Listener Fehler:', err);
    }
  }
}

function setDriveState(patch) {
  Object.assign(state, patch);
  emitStatus();
}

export function getDriveState() {
  return { ...state };
}

export function subscribeDriveStatus(listener) {
  statusListeners.add(listener);
  return () => statusListeners.delete(listener);
}

export function subscribeRemoteSyncData(listener) {
  remoteChangeListeners.add(listener);
  return () => remoteChangeListeners.delete(listener);
}

function notifyRemoteDataUpdated() {
  for (const listener of remoteChangeListeners) {
    try {
      listener();
    } catch (err) {
      console.error('[Drive] Remote-Change-Listener Fehler:', err);
    }
  }
}

/* =========================================================================
   Konfliktlösung (reine Funktion, updatedAt gewinnt)
   ========================================================================= */

/**
 * Führt lokale und entfernte Unterrichtsunterlagen-Datensätze per updatedAt zusammen.
 * Neuere Version gewinnt automatisch; Papierkorb (deletedAt) wird vollständig mitsynchronisiert;
 * abgelaufene Papierkorb-Einträge (> 14 Tage) werden nicht wiederbelebt.
 * @param {object[]} localRecords
 * @param {object[]} remoteRecords
 * @param {{ nowMs?: number, preserveLocalBlobs?: boolean }} [options]
 * @returns {{ merged: object[], localChanged: boolean, remoteChanged: boolean }}
 */
export function mergeRecordsByUpdatedAt(localRecords, remoteRecords, options = {}) {
  const nowMs = options.nowMs ?? Date.now();
  const cutoffMs = nowMs - TRASH_RETENTION_DAYS * MS_PER_DAY;
  const preserveLocalBlobs = options.preserveLocalBlobs !== false;

  const localMap = new Map();
  for (const rec of localRecords || []) {
    if (rec && rec.id) localMap.set(rec.id, rec);
  }

  const remoteMap = new Map();
  for (const rec of remoteRecords || []) {
    if (rec && rec.id) remoteMap.set(rec.id, rec);
  }

  const allIds = new Set([...localMap.keys(), ...remoteMap.keys()]);
  const merged = [];
  let localChanged = false;
  let remoteChanged = false;

  for (const id of allIds) {
    const local = localMap.get(id) || null;
    const remote = remoteMap.get(id) || null;

    let winner;
    if (local && !remote) {
      winner = { ...local };
      remoteChanged = true;
    } else if (!local && remote) {
      winner = { ...remote };
      localChanged = true;
    } else {
      const localTs = toTimestampMs(local.updatedAt) || 0;
      const remoteTs = toTimestampMs(remote.updatedAt) || 0;

      if (remoteTs > localTs) {
        winner = { ...remote };
        if (
          preserveLocalBlobs &&
          local.blob instanceof Blob &&
          local.driveFileId &&
          local.driveFileId === remote.driveFileId
        ) {
          winner.blob = local.blob;
          winner.offlineAvailable = true;
        }
        localChanged = true;
      } else if (localTs > remoteTs) {
        winner = { ...local };
        if (!winner.driveFileId && remote.driveFileId) {
          winner.driveFileId = remote.driveFileId;
          winner.driveFileName = remote.driveFileName;
        }
        remoteChanged = true;
      } else {
        winner = { ...local };
        if (!winner.driveFileId && remote.driveFileId) {
          winner.driveFileId = remote.driveFileId;
          winner.driveFileName = remote.driveFileName;
          localChanged = true;
        }
      }
    }

    if (winner.deletedAt !== null && winner.deletedAt !== undefined) {
      const delMs = toTimestampMs(winner.deletedAt);
      if (delMs !== null && delMs < cutoffMs) {
        remoteChanged = true;
        continue;
      }
    }

    merged.push(winner);
  }

  return { merged, localChanged, remoteChanged };
}

/* =========================================================================
   Google Identity Services (OAuth 2.0)
   ========================================================================= */

function loadGoogleIdentityScript() {
  if (window.google?.accounts?.oauth2) {
    return Promise.resolve();
  }
  if (gisLoadPromise) {
    return gisLoadPromise;
  }

  gisLoadPromise = new Promise((resolve, reject) => {
    const existing = document.querySelector(`script[src="${GIS_SCRIPT_URL}"]`);
    if (existing) {
      existing.addEventListener('load', () => resolve());
      existing.addEventListener('error', () => {
        gisLoadPromise = null;
        reject(new Error('Google Identity Services konnte nicht geladen werden.'));
      });
      return;
    }

    const script = document.createElement('script');
    script.src = GIS_SCRIPT_URL;
    script.async = true;
    script.defer = true;
    script.onload = () => {
      if (window.google?.accounts?.oauth2) {
        resolve();
      } else {
        gisLoadPromise = null;
        reject(new Error('Google Identity Services wurde geladen, ist aber nicht verfügbar.'));
      }
    };
    script.onerror = () => {
      script.remove();
      gisLoadPromise = null;
      reject(new Error('Google Identity Services konnte nicht geladen werden. Bitte Internetverbindung prüfen.'));
    };
    document.head.appendChild(script);
  });

  return gisLoadPromise;
}

function hasValidToken() {
  return Boolean(accessToken && Date.now() < tokenExpiresAt - 60_000);
}

function normalizeWorkerUrl(rawUrl) {
  return String(rawUrl || '').trim().replace(/\/+$/, '');
}

function hasTokenWorkerConfigured(urlOverride = null, secretOverride = null) {
  const url = normalizeWorkerUrl(urlOverride !== null ? urlOverride : state.tokenWorkerUrl);
  const secret = String(secretOverride !== null ? secretOverride : state.tokenWorkerSecret || '').trim();
  return Boolean(url && secret && /^https?:\/\//i.test(url));
}

async function requestAccessTokenFromWorker(urlOverride = null, secretOverride = null) {
  if (!navigator.onLine) {
    throw new Error('Keine Internetverbindung.');
  }
  const baseUrl = normalizeWorkerUrl(urlOverride !== null ? urlOverride : state.tokenWorkerUrl);
  const secret = String(secretOverride !== null ? secretOverride : state.tokenWorkerSecret || '').trim();
  if (!baseUrl || !secret) {
    throw new DriveAuthError('Cloudflare Worker ist nicht konfiguriert.');
  }

  const res = await fetch(`${baseUrl}/token`, {
    method: 'POST',
    headers: {
      'X-Fisi-Secret': secret
    }
  });

  let data = null;
  try {
    data = await res.json();
  } catch {
    data = null;
  }

  if (!res.ok || !data?.access_token) {
    throw new DriveAuthError(
      data?.message || data?.error || `Cloudflare Worker Fehler (HTTP ${res.status}).`
    );
  }

  await saveTokenCache(data.access_token, data.expires_in);
  return data.access_token;
}

async function saveTokenCache(token, expiresInSeconds) {
  accessToken = token;
  tokenExpiresAt = Date.now() + Math.max(60, Number(expiresInSeconds) || 3500) * 1000;
  await Promise.all([
    setSetting(SETTING_KEYS.ACCESS_TOKEN, accessToken, { fromSync: true }),
    setSetting(SETTING_KEYS.TOKEN_EXPIRES_AT, tokenExpiresAt, { fromSync: true })
  ]);
  if (state.connected && (state.status === 'auth-required' || state.status === 'error')) {
    setDriveState({
      status: state.lastSyncAt ? 'synced' : 'connected',
      errorMessage: null
    });
  }
}

async function clearTokenCache() {
  accessToken = null;
  tokenExpiresAt = 0;
  await Promise.all([
    setSetting(SETTING_KEYS.ACCESS_TOKEN, null, { fromSync: true }),
    setSetting(SETTING_KEYS.TOKEN_EXPIRES_AT, 0, { fromSync: true })
  ]);
}

function requestAccessToken({ clientId, prompt, hint = '' }) {
  if (!navigator.onLine) {
    return Promise.reject(new Error('Keine Internetverbindung.'));
  }

  const runTokenRequest = () =>
    new Promise((resolve, reject) => {
      let settled = false;
      const clientConfig = {
        client_id: clientId,
        scope: GOOGLE_OAUTH_SCOPES,
        callback: async (response) => {
          if (settled) return;
          settled = true;
          if (response.error) {
            const err = new DriveAuthError(
              response.error_description || response.error || 'Google-Anmeldung fehlgeschlagen.'
            );
            err.oauthError = response.error;
            reject(err);
            return;
          }
          if (!response.access_token) {
            reject(new DriveAuthError('Kein Access-Token von Google erhalten.'));
            return;
          }
          await saveTokenCache(response.access_token, response.expires_in);
          resolve(response.access_token);
        },
        error_callback: (err) => {
          if (settled) return;
          settled = true;
          reject(
            new DriveAuthError(
              err?.message || err?.type || 'Google-Anmeldefenster wurde geschlossen oder blockiert.'
            )
          );
        }
      };

      if (hint) {
        clientConfig.hint = hint;
      }

      const tokenClient = window.google.accounts.oauth2.initTokenClient(clientConfig);
      tokenClient.requestAccessToken({ prompt });
    });

  // Synchron innerhalb der Benutzer-Geste starten, falls GIS bereits vorgeladen ist
  if (window.google?.accounts?.oauth2) {
    return runTokenRequest();
  }
  return loadGoogleIdentityScript().then(runTokenRequest);
}

async function ensureActiveToken({ interactive = false, forceConsent = false } = {}) {
  if (hasValidToken()) {
    return accessToken;
  }

  // Parallele Aktionen teilen sich einen einzigen Token-Abruf (niemals mehrere Anfragen/Popups gleichzeitig)
  if (inFlightTokenPromise) {
    return inFlightTokenPromise;
  }

  // 1. Stiller, popup-freier Token-Abruf über eigenen Cloudflare Worker (funktioniert auch im Hintergrund!)
  if (!forceConsent && hasTokenWorkerConfigured()) {
    inFlightTokenPromise = requestAccessTokenFromWorker().finally(() => {
      inFlightTokenPromise = null;
    });
    try {
      return await inFlightTokenPromise;
    } catch (workerErr) {
      console.warn('[Drive] Cloudflare Worker Token-Abruf fehlgeschlagen:', workerErr);
      if (!interactive) {
        throw workerErr instanceof DriveAuthError
          ? workerErr
          : new DriveAuthError(workerErr?.message || 'Token-Erneuerung über Worker fehlgeschlagen.');
      }
      // Falls interaktiv (Klick) und Worker temporär nicht erreichbar: sauber auf GIS-Popup zurückfallen
    }
  }

  if (!state.clientId) {
    throw new DriveAuthError('Bitte zuerst die Google OAuth Client-ID in den Einstellungen speichern.');
  }
  if (!interactive) {
    // Im Hintergrund ohne Klick blockieren Browser GIS-Popups – sauber als auth-required melden statt Fehler
    throw new DriveAuthError('Google-Sitzung abgelaufen (1 Klick unten links zum Fortsetzen).');
  }

  const hint = state.userEmail || '';
  const promptMode = !forceConsent && hint ? '' : 'consent';
  inFlightTokenPromise = requestAccessToken({
    clientId: state.clientId,
    prompt: promptMode,
    hint
  }).finally(() => {
    inFlightTokenPromise = null;
  });

  return inFlightTokenPromise;
}

/* =========================================================================
   Google Drive REST API v3 Operationen
   ========================================================================= */

function escapeDriveQueryValue(str) {
  return String(str || '').replace(/\\/g, '\\\\').replace(/'/g, "\\'");
}

async function driveFetch(url, options = {}) {
  if (!navigator.onLine) {
    throw new Error('Offline');
  }
  if (!accessToken) {
    throw new DriveAuthError('Nicht bei Google Drive angemeldet.');
  }

  const headers = new Headers(options.headers || {});
  headers.set('Authorization', `Bearer ${accessToken}`);

  const response = await fetch(url, {
    ...options,
    headers
  });

  if (response.status === 401) {
    await clearTokenCache();
    throw new DriveAuthError('Google-Sitzung abgelaufen. Bitte erneut verbinden.');
  }

  if (!response.ok) {
    let detail = `HTTP ${response.status}`;
    try {
      const errJson = await response.json();
      if (errJson?.error?.message) {
        detail = errJson.error.message;
      }
    } catch {
      // ignore parse failure
    }
    throw new Error(`Google Drive API Fehler: ${detail}`);
  }

  return response;
}

async function fetchDriveUserProfile() {
  const res = await driveFetch(`${DRIVE_API_BASE}/about?fields=user(displayName,emailAddress)`);
  const data = await res.json();
  return data?.user || null;
}

/* =========================================================================
   Google Calendar REST API v3 (nur lesend: calendar.readonly)
   ========================================================================= */

function normalizeCalendarEvent(raw) {
  if (!raw) return null;
  const startRaw = raw.start?.dateTime || raw.start?.date || '';
  const endRaw = raw.end?.dateTime || raw.end?.date || '';
  const allDay = Boolean(raw.start?.date && !raw.start?.dateTime);

  return {
    id: raw.id || `${startRaw}_${raw.summary || ''}`,
    summary: raw.summary || '(Ohne Titel)',
    description: raw.description || '',
    start: startRaw,
    end: endRaw,
    allDay,
    location: raw.location || '',
    htmlLink: raw.htmlLink || '',
    recurringEventId: raw.recurringEventId || null,
    fisiVacationId: raw.extendedProperties?.private?.fisiVacationId || null,
    fisiSeriesId: raw.extendedProperties?.private?.fisiSeriesId || null
  };
}

/**
 * Lädt die verfügbaren Google-Kalender des verbundenen Kontos.
 */
export async function fetchGoogleCalendars() {
  const url = `${CALENDAR_API_BASE}/users/me/calendarList?minAccessRole=reader&fields=items(id,summary,primary,backgroundColor)`;
  const res = await driveFetch(url);
  const data = await res.json();
  const items = Array.isArray(data.items) ? data.items : [];

  const list = items
    .map((cal) => ({
      id: cal.primary ? 'primary' : cal.id,
      rawId: cal.id,
      summary: cal.primary ? `${cal.summary || 'Hauptkalender'} (Hauptkalender)` : cal.summary || cal.id,
      primary: Boolean(cal.primary),
      color: cal.backgroundColor || null
    }))
    .sort((a, b) => Number(b.primary) - Number(a.primary) || a.summary.localeCompare(b.summary, 'de'));

  await setSetting(SETTING_KEYS.CALENDAR_LIST, list, { fromSync: true });
  setDriveState({ calendars: list });
  return list;
}

/**
 * Lädt die nächsten kommenden Termine aus dem gewählten Google Kalender
 * und speichert sie lokal als Offline-Cache.
 * @param {{ interactive?: boolean, calendarId?: string }} [options]
 */
export async function syncGoogleCalendar(options = {}) {
  const { interactive = false } = options;
  if (!state.connected || !state.clientId) {
    return { ok: false, reason: 'not-connected' };
  }
  if (!navigator.onLine) {
    return { ok: false, reason: 'offline' };
  }

  try {
    await ensureActiveToken({ interactive });

    const calendars = await fetchGoogleCalendars();
    let targetCalId = options.calendarId || state.calendarId || 'primary';
    const matchedCal =
      calendars.find((c) => c.id === targetCalId || c.rawId === targetCalId) ||
      calendars.find((c) => c.primary) ||
      calendars[0];

    if (matchedCal) {
      targetCalId = matchedCal.id;
    }

    const targetCalName = matchedCal?.summary || 'Hauptkalender';
    const nowDt = new Date();
    const timeMin = new Date(nowDt.getFullYear(), nowDt.getMonth() - 1, 1).toISOString();
    const timeMax = new Date(nowDt.getFullYear() + 1, nowDt.getMonth() + 1, 1).toISOString();
    const eventsUrl =
      `${CALENDAR_API_BASE}/calendars/${encodeURIComponent(targetCalId)}/events` +
      `?timeMin=${encodeURIComponent(timeMin)}` +
      `&timeMax=${encodeURIComponent(timeMax)}` +
      `&singleEvents=true&orderBy=startTime&maxResults=${MAX_CALENDAR_EVENTS}` +
      `&fields=items(id,summary,description,start,end,location,htmlLink,recurringEventId,extendedProperties)`;

    const res = await driveFetch(eventsUrl);
    const data = await res.json();
    const events = (Array.isArray(data.items) ? data.items : [])
      .map(normalizeCalendarEvent)
      .filter(Boolean);

    const prevSignature = JSON.stringify({
      calendarId: state.calendarId,
      calendarName: state.calendarName,
      calendarEvents: state.calendarEvents
    });
    const nextSignature = JSON.stringify({
      calendarId: targetCalId,
      calendarName: targetCalName,
      calendarEvents: events
    });
    const calendarChanged = prevSignature !== nextSignature;

    const syncedAt = nowIso();
    await Promise.all([
      setSetting(SETTING_KEYS.CALENDAR_ID, targetCalId, { fromSync: true }),
      setSetting(SETTING_KEYS.CALENDAR_NAME, targetCalName, { fromSync: true }),
      setSetting(SETTING_KEYS.CALENDAR_EVENTS, events, { fromSync: true }),
      setSetting(SETTING_KEYS.CALENDAR_LAST_SYNC_AT, syncedAt, { fromSync: true })
    ]);

    setDriveState({
      calendarId: targetCalId,
      calendarName: targetCalName,
      calendarEvents: events,
      calendarLastSyncAt: syncedAt,
      calendarError: null
    });

    if (calendarChanged) {
      notifyRemoteDataUpdated();
    }
    return { ok: true, events, changed: calendarChanged };
  } catch (err) {
    console.warn('[Calendar] Abruf fehlgeschlagen:', err);
    const errMsg =
      err instanceof DriveAuthError
        ? 'Kalender-Freigabe fehlt oder Sitzung abgelaufen. Bitte Google erneut verbinden.'
        : err?.message || 'Google Kalender konnte nicht geladen werden (ist die Google Calendar API aktiviert?).';
    setDriveState({ calendarError: errMsg });
    return { ok: false, reason: 'calendar-error', error: errMsg };
  }
}

/**
 * Speichert den ausgewählten Google Kalender und lädt sofort dessen Termine.
 * @param {string} calendarId
 */
export async function selectGoogleCalendar(calendarId) {
  const selected =
    state.calendars.find((c) => c.id === calendarId || c.rawId === calendarId) || null;
  const nextId = selected ? selected.id : calendarId || 'primary';
  const nextName = selected ? selected.summary : 'Hauptkalender';

  await Promise.all([
    setSetting(SETTING_KEYS.CALENDAR_ID, nextId),
    setSetting(SETTING_KEYS.CALENDAR_NAME, nextName)
  ]);

  setDriveState({
    calendarId: nextId,
    calendarName: nextName,
    calendarError: null
  });

  if (state.connected && navigator.onLine) {
    return syncGoogleCalendar({ interactive: true, calendarId: nextId });
  }
  return { ok: true };
}

function getLocalTimeZone() {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || 'Europe/Berlin';
  } catch {
    return 'Europe/Berlin';
  }
}

function isCalendarWriteScopeError(err) {
  const msg = String(err?.message || '').toLowerCase();
  return (
    msg.includes('403') ||
    msg.includes('insufficient') ||
    msg.includes('permission') ||
    msg.includes('forbidden')
  );
}

function toLocalDateTimeParts(dateStr, timeStr = '00:00') {
  const [y, m, d] = String(dateStr).split('-').map(Number);
  const [hh, mm] = String(timeStr || '00:00').split(':').map(Number);
  return new Date(y, (m || 1) - 1, d || 1, hh || 0, mm || 0, 0, 0);
}

function formatLocalDateIso(dt) {
  const y = dt.getFullYear();
  const m = String(dt.getMonth() + 1).padStart(2, '0');
  const d = String(dt.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

function formatLocalDateTimeIso(dt) {
  const hh = String(dt.getHours()).padStart(2, '0');
  const mm = String(dt.getMinutes()).padStart(2, '0');
  return `${formatLocalDateIso(dt)}T${hh}:${mm}:00`;
}

function formatUtcRruleUntil(dt) {
  const y = dt.getUTCFullYear();
  const m = String(dt.getUTCMonth() + 1).padStart(2, '0');
  const d = String(dt.getUTCDate()).padStart(2, '0');
  const hh = String(dt.getUTCHours()).padStart(2, '0');
  const mm = String(dt.getUTCMinutes()).padStart(2, '0');
  const ss = String(dt.getUTCSeconds()).padStart(2, '0');
  return `${y}${m}${d}T${hh}${mm}${ss}Z`;
}

export const MAX_SUBDAILY_REPEAT_EVENTS = 50;

/**
 * Erstellt einen neuen Termin (einzelner Termin, mehrtägig oder wiederholend in
 * Minuten, Stunden, Tagen, Wochen, Monaten oder Jahren) direkt im ausgewählten Google Kalender.
 * @param {{
 *   summary: string,
 *   date: string,
 *   endDate?: string,
 *   allDay?: boolean,
 *   startTime?: string,
 *   endTime?: string,
 *   location?: string,
 *   description?: string,
 *   recurrence?: {
 *     enabled: boolean,
 *     interval: number,
 *     unit: 'minutes' | 'hours' | 'days' | 'weeks' | 'months' | 'years',
 *     untilDate?: string,
 *     untilTime?: string
 *   } | null
 * }} payload
 */
export async function createGoogleCalendarEvent(payload) {
  if (!state.connected || !state.clientId) {
    throw new Error('Bitte zuerst in den Einstellungen mit Google verbinden.');
  }
  if (!navigator.onLine) {
    throw new Error('Keine Internetverbindung – Termin konnte nicht in Google Kalender gespeichert werden.');
  }

  const summary = String(payload?.summary || '').trim();
  const startDate = String(payload?.date || '').trim();
  const endDate = String(payload?.endDate || startDate).trim() || startDate;
  if (!summary || !startDate) {
    throw new Error('Bitte Titel und Startdatum angeben.');
  }
  if (endDate < startDate) {
    throw new Error('Das Enddatum darf nicht vor dem Startdatum liegen.');
  }

  const rec = payload.recurrence?.enabled ? payload.recurrence : null;
  const unit = rec?.unit || 'days';
  const interval = Math.max(1, Math.round(Number(rec?.interval) || 1));
  const isSubDaily = Boolean(rec && (unit === 'minutes' || unit === 'hours'));
  const allDay = isSubDaily ? false : payload.allDay !== false;
  const tz = getLocalTimeZone();

  const startTime = String(payload.startTime || '09:00').trim();
  const endTime = String(payload.endTime || '10:00').trim();

  if (!allDay) {
    const startDt = toLocalDateTimeParts(startDate, startTime);
    const endDt = toLocalDateTimeParts(endDate, endTime);
    if (endDt.getTime() <= startDt.getTime()) {
      throw new Error('Das Ende (Datum/Uhrzeit) muss nach dem Start liegen.');
    }
  }

  await ensureActiveToken({ interactive: true });
  const targetCalId = state.calendarId || 'primary';
  const eventsEndpoint = `${CALENDAR_API_BASE}/calendars/${encodeURIComponent(targetCalId)}/events`;
  const description = String(payload.description || '').trim() || undefined;
  const location = String(payload.location || '').trim() || undefined;

  // 1. Minuten / Stunden: Google Calendar API lehnt FREQ=MINUTELY/HOURLY in RRULE ab -> einzelne Serien-Termine anlegen
  if (isSubDaily) {
    const untilDate = String(rec.untilDate || '').trim();
    const untilTime = String(rec.untilTime || '23:59').trim();
    if (!untilDate) {
      throw new Error('Für Wiederholungen in Minuten oder Stunden bitte ein Enddatum und eine Enduhrzeit angeben.');
    }

    const firstStart = toLocalDateTimeParts(startDate, startTime);
    const firstEnd = toLocalDateTimeParts(endDate, endTime);
    const durationMs = Math.max(60_000, firstEnd.getTime() - firstStart.getTime());
    const untilDt = toLocalDateTimeParts(untilDate, untilTime);

    if (untilDt.getTime() < firstStart.getTime()) {
      throw new Error('Das Ende der Wiederholung darf nicht vor dem Starttermin liegen.');
    }

    const stepMs = unit === 'minutes' ? interval * 60_000 : interval * 3_600_000;
    const occurrences = [];
    for (let t = firstStart.getTime(); t <= untilDt.getTime(); t += stepMs) {
      occurrences.push(new Date(t));
      if (occurrences.length > MAX_SUBDAILY_REPEAT_EVENTS) {
        throw new Error(
          `Zu viele Einzeltermine (maximal ${MAX_SUBDAILY_REPEAT_EVENTS} pro Vorgang). Bitte Intervall vergrößern oder Endzeitpunkt näher wählen.`
        );
      }
    }

    try {
      const createdEvents = [];
      for (const occStart of occurrences) {
        const occEnd = new Date(occStart.getTime() + durationMs);
        const body = {
          summary,
          description,
          location,
          start: { dateTime: formatLocalDateTimeIso(occStart), timeZone: tz },
          end: { dateTime: formatLocalDateTimeIso(occEnd), timeZone: tz }
        };
        const res = await driveFetch(eventsEndpoint, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json; charset=utf-8' },
          body: JSON.stringify(body)
        });
        createdEvents.push(await res.json());
      }
      await syncGoogleCalendar({ interactive: false });
      return {
        ok: true,
        count: createdEvents.length,
        event: createdEvents[0],
        calendarId: targetCalId
      };
    } catch (err) {
      if (isCalendarWriteScopeError(err)) {
        throw new Error(
          'Schreibrecht für Google Kalender fehlt noch. Bitte in den Einstellungen einmal „Trennen“ und wieder „Mit Google verbinden“ klicken.'
        );
      }
      throw err;
    }
  }

  // 2. Einzeltermin oder native Google-Calendar-Wiederholung (Tage, Wochen, Monate, Jahre)
  const eventBody = {
    summary,
    description,
    location
  };

  if (allDay) {
    eventBody.start = { date: startDate };
    eventBody.end = { date: addDaysToIsoDate(endDate, 1) };
  } else {
    eventBody.start = { dateTime: `${startDate}T${startTime}:00`, timeZone: tz };
    eventBody.end = { dateTime: `${endDate}T${endTime}:00`, timeZone: tz };
  }

  if (rec) {
    const freqMap = {
      days: 'DAILY',
      weeks: 'WEEKLY',
      months: 'MONTHLY',
      years: 'YEARLY'
    };
    const freq = freqMap[unit] || 'DAILY';
    const rruleParts = [`FREQ=${freq}`, `INTERVAL=${interval}`];

    const untilDate = String(rec.untilDate || '').trim();
    if (untilDate) {
      if (untilDate < startDate) {
        throw new Error('Das Enddatum der Wiederholung darf nicht vor dem Startdatum liegen.');
      }
      if (allDay) {
        rruleParts.push(`UNTIL=${untilDate.replace(/-/g, '')}`);
      } else {
        const untilTime = String(rec.untilTime || '23:59').trim();
        const untilDt = toLocalDateTimeParts(untilDate, untilTime);
        const firstStart = toLocalDateTimeParts(startDate, startTime);
        if (untilDt.getTime() < firstStart.getTime()) {
          throw new Error('Das Ende der Wiederholung darf nicht vor dem Starttermin liegen.');
        }
        rruleParts.push(`UNTIL=${formatUtcRruleUntil(untilDt)}`);
      }
    }

    eventBody.recurrence = [`RRULE:${rruleParts.join(';')}`];
  }

  try {
    const res = await driveFetch(eventsEndpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json; charset=utf-8' },
      body: JSON.stringify(eventBody)
    });
    const created = await res.json();
    await syncGoogleCalendar({ interactive: false });
    return { ok: true, count: 1, event: created, calendarId: targetCalId };
  } catch (err) {
    if (isCalendarWriteScopeError(err)) {
      throw new Error(
        'Schreibrecht für Google Kalender fehlt noch. Bitte in den Einstellungen einmal „Trennen“ und wieder „Mit Google verbinden“ klicken.'
      );
    }
    throw err;
  }
}

/**
 * Aktualisiert einen bestehenden Termin direkt im ausgewählten Google Kalender (PATCH).
 * @param {string} eventId
 * @param {{
 *   summary: string,
 *   date: string,
 *   endDate?: string,
 *   allDay?: boolean,
 *   startTime?: string,
 *   endTime?: string,
 *   location?: string,
 *   description?: string,
 *   calendarId?: string | null
 * }} payload
 */
export async function updateGoogleCalendarEvent(eventId, payload) {
  if (!eventId) {
    throw new Error('Termin-ID fehlt.');
  }
  if (!state.connected || !state.clientId) {
    throw new Error('Bitte zuerst in den Einstellungen mit Google verbinden.');
  }
  if (!navigator.onLine) {
    throw new Error('Keine Internetverbindung – Termin konnte nicht gespeichert werden.');
  }

  const summary = String(payload?.summary || '').trim();
  const startDate = String(payload?.date || '').trim();
  const endDate = String(payload?.endDate || startDate).trim() || startDate;
  if (!summary || !startDate) {
    throw new Error('Bitte Titel und Startdatum angeben.');
  }
  if (endDate < startDate) {
    throw new Error('Das Enddatum darf nicht vor dem Startdatum liegen.');
  }

  const allDay = Boolean(payload?.allDay);
  const tz = getLocalTimeZone();
  const startTime = String(payload?.startTime || '09:00').trim();
  const endTime = String(payload?.endTime || '10:00').trim();

  if (!allDay) {
    const startDt = toLocalDateTimeParts(startDate, startTime);
    const endDt = toLocalDateTimeParts(endDate, endTime);
    if (endDt.getTime() <= startDt.getTime()) {
      throw new Error('Das Ende (Datum/Uhrzeit) muss nach dem Start liegen.');
    }
  }

  await ensureActiveToken({ interactive: true });
  const targetCalId = payload?.calendarId || state.calendarId || 'primary';
  const eventEndpoint = `${CALENDAR_API_BASE}/calendars/${encodeURIComponent(targetCalId)}/events/${encodeURIComponent(eventId)}`;

  const eventBody = {
    summary,
    location: String(payload?.location || '').trim(),
    description: String(payload?.description || '').trim(),
    start: allDay
      ? { date: startDate, dateTime: null }
      : { date: null, dateTime: `${startDate}T${startTime}:00`, timeZone: tz },
    end: allDay
      ? { date: addDaysToIsoDate(endDate, 1), dateTime: null }
      : { date: null, dateTime: `${endDate}T${endTime}:00`, timeZone: tz }
  };

  try {
    const res = await driveFetch(eventEndpoint, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json; charset=utf-8' },
      body: JSON.stringify(eventBody)
    });
    const updated = await res.json();
    await syncGoogleCalendar({ interactive: false });
    return { ok: true, event: updated, calendarId: targetCalId };
  } catch (err) {
    if (isCalendarWriteScopeError(err)) {
      throw new Error(
        'Schreibrecht für Google Kalender fehlt noch. Bitte in den Einstellungen einmal „Trennen“ und wieder „Mit Google verbinden“ klicken.'
      );
    }
    throw err;
  }
}

/**
 * Löscht einen Termin im Google Kalender (ignoriert 404/410, falls bereits manuell entfernt).
 * @param {string} eventId
 * @param {string | null} [calendarId]
 * @param {{ interactive?: boolean }} [options]
 */
export async function deleteGoogleCalendarEvent(eventId, calendarId = null, options = {}) {
  const { interactive = false } = options;
  if (!eventId || !state.connected || !state.clientId || !navigator.onLine) {
    return { ok: false, reason: 'skipped', error: 'Keine aktive Google-Verbindung oder offline.' };
  }

  const targetCalId = calendarId || state.calendarId || 'primary';
  try {
    await ensureActiveToken({ interactive });
    const res = await fetch(
      `${CALENDAR_API_BASE}/calendars/${encodeURIComponent(targetCalId)}/events/${encodeURIComponent(eventId)}`,
      {
        method: 'DELETE',
        headers: { Authorization: `Bearer ${accessToken}` }
      }
    );
    if (res.status === 404 || res.status === 410 || res.ok) {
      await syncGoogleCalendar({ interactive: false });
      return { ok: true };
    }
    if (res.status === 403) {
      return {
        ok: false,
        reason: 'scope-missing',
        error:
          'Schreibrecht für Google Kalender fehlt noch. Bitte in den Einstellungen einmal „Trennen“ und wieder „Mit Google verbinden“ klicken.'
      };
    }
    return { ok: false, reason: 'http-error', error: `Termin konnte nicht gelöscht werden (HTTP ${res.status}).` };
  } catch (err) {
    return {
      ok: false,
      reason: 'error',
      error: err?.message || 'Termin konnte nicht gelöscht werden.'
    };
  }
}

/**
 * Synchronisiert eine Hausaufgabe (mit Fälligkeitsdatum) automatisch mit dem Google Kalender.
 * Aktualisiert bestehende Termine ohne Duplikate und entfernt sie bei Deaktivierung.
 * @param {object} homework
 */
export async function syncHomeworkToGoogleCalendar(homework) {
  if (!homework) return { ok: false, reason: 'invalid' };
  if (!state.connected || !state.clientId || !navigator.onLine) {
    return { ok: false, reason: 'offline-or-disconnected' };
  }

  const wantsSync = homework.syncToCalendar !== false && Boolean(homework.dueDate);
  const existingEventId = homework.googleCalendarEventId || null;
  const existingCalId = homework.googleCalendarId || state.calendarId || 'primary';

  if (!wantsSync) {
    if (existingEventId) {
      await deleteGoogleCalendarEvent(existingEventId, existingCalId);
      return { ok: true, deleted: true, eventId: null, calendarId: null };
    }
    return { ok: true, skipped: true, eventId: null, calendarId: null };
  }

  const targetCalId = existingCalId || state.calendarId || 'primary';
  const subjectPart = homework.subject ? ` (${homework.subject})` : '';
  const summary = `${homework.completed ? '✓ ' : ''}Hausaufgabe: ${homework.title}${subjectPart}`;

  const descParts = [];
  if (homework.subject) descParts.push(`Fach/Bereich: ${homework.subject}`);
  if (homework.priority && homework.priority !== 'Normal') {
    descParts.push(`Priorität: ${homework.priority}`);
  }
  if (homework.description) descParts.push('', homework.description);
  if (Array.isArray(homework.subtasks) && homework.subtasks.length > 0) {
    descParts.push('', 'Checkliste:');
    for (const st of homework.subtasks) {
      descParts.push(`${st.done ? '[x]' : '[ ]'} ${st.text}`);
    }
  }

  const eventBody = {
    summary,
    description: descParts.join('\n').trim() || undefined,
    start: { date: homework.dueDate },
    end: { date: addDaysToIsoDate(homework.dueDate, 1) }
  };

  try {
    await ensureActiveToken({ interactive: false });

    // Falls bereits ein Termin existiert: aktualisieren (PATCH), bei 404/410 neu anlegen
    if (existingEventId) {
      const patchRes = await fetch(
        `${CALENDAR_API_BASE}/calendars/${encodeURIComponent(targetCalId)}/events/${encodeURIComponent(existingEventId)}`,
        {
          method: 'PATCH',
          headers: {
            Authorization: `Bearer ${accessToken}`,
            'Content-Type': 'application/json; charset=utf-8'
          },
          body: JSON.stringify(eventBody)
        }
      );

      if (patchRes.ok) {
        const updated = await patchRes.json();
        await syncGoogleCalendar({ interactive: false });
        return { ok: true, eventId: updated.id || existingEventId, calendarId: targetCalId };
      }
      if (patchRes.status === 403) {
        return { ok: false, reason: 'scope-missing' };
      }
      if (patchRes.status !== 404 && patchRes.status !== 410) {
        return { ok: false, reason: 'http-error' };
      }
    }

    const postRes = await driveFetch(
      `${CALENDAR_API_BASE}/calendars/${encodeURIComponent(targetCalId)}/events`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json; charset=utf-8' },
        body: JSON.stringify(eventBody)
      }
    );
    const created = await postRes.json();
    await syncGoogleCalendar({ interactive: false });
    return { ok: true, eventId: created.id, calendarId: targetCalId };
  } catch (err) {
    if (isCalendarWriteScopeError(err)) {
      return { ok: false, reason: 'scope-missing' };
    }
    console.warn('[Calendar] Hausaufgaben-Sync fehlgeschlagen:', err);
    return { ok: false, reason: 'error', error: err?.message };
  }
}

/**
 * Erstellt oder ersetzt sauber eine wiederkehrende Termin-Serie inkl. EXDATE-Ausnahmen
 * direkt im ausgewählten Google Kalender.
 * Bei bestehender eventId wird der alte Master-Termin sauber gelöscht und neu angelegt,
 * damit Google Calendar alle EXDATE-Ausnahmen zuverlässig ohne Alt-Instanzen neu berechnet.
 * @param {{ eventId?: string | null, calendarId?: string | null, eventBody: object, interactive?: boolean }} options
 */
export async function upsertRecurringGoogleCalendarEvent({
  eventId = null,
  calendarId = null,
  eventBody,
  interactive = false
}) {
  if (!state.connected || !state.clientId || !navigator.onLine) {
    return { ok: false, reason: 'offline-or-disconnected' };
  }

  const targetCalId = calendarId || state.calendarId || 'primary';

  try {
    await ensureActiveToken({ interactive });

    // Bestehende Serie sauber entfernen, damit Google Calendar alle neuen EXDATE-Ausnahmen 100 % übernimmt
    if (eventId) {
      const delRes = await fetch(
        `${CALENDAR_API_BASE}/calendars/${encodeURIComponent(targetCalId)}/events/${encodeURIComponent(eventId)}`,
        {
          method: 'DELETE',
          headers: { Authorization: `Bearer ${accessToken}` }
        }
      );
      if (delRes.status === 403) {
        return { ok: false, reason: 'scope-missing' };
      }
      // 204/200/404/410 sind alle ok (404/410 = bereits gelöscht)
    }

    const postRes = await driveFetch(
      `${CALENDAR_API_BASE}/calendars/${encodeURIComponent(targetCalId)}/events`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json; charset=utf-8' },
        body: JSON.stringify(eventBody)
      }
    );
    const created = await postRes.json();
    await syncGoogleCalendar({ interactive: false });
    return { ok: true, eventId: created.id, calendarId: targetCalId };
  } catch (err) {
    if (isCalendarWriteScopeError(err)) {
      return { ok: false, reason: 'scope-missing' };
    }
    console.warn('[Calendar] Serien-Sync fehlgeschlagen:', err);
    return { ok: false, reason: 'error', error: err?.message };
  }
}

/**
 * Erstellt oder aktualisiert einen ganztägigen (auch mehrtägigen) Urlaubs-Termin in Google Kalender.
 * @param {{ startDate: string, endDate: string, note?: string, googleCalendarEventId?: string | null, googleCalendarId?: string | null }} vacation
 * @param {{ interactive?: boolean }} [options]
 */
export async function syncVacationEntryToGoogleCalendar(vacation, { interactive = false } = {}) {
  if (!vacation || !vacation.startDate || !vacation.endDate) {
    return { ok: false, reason: 'invalid' };
  }
  if (!state.connected || !state.clientId || !navigator.onLine) {
    return { ok: false, reason: 'offline-or-disconnected' };
  }

  const targetCalId = vacation.googleCalendarId || state.calendarId || 'primary';
  const summary = vacation.note ? `Urlaub · ${vacation.note}` : 'Urlaub';
  const eventBody = {
    summary,
    description: 'Automatisch eingetragen vom FISI-Organizer (Wochenplan).',
    start: { date: vacation.startDate },
    end: { date: addDaysToIsoDate(vacation.endDate, 1) }
  };

  try {
    await ensureActiveToken({ interactive });

    if (vacation.googleCalendarEventId) {
      const patchRes = await fetch(
        `${CALENDAR_API_BASE}/calendars/${encodeURIComponent(targetCalId)}/events/${encodeURIComponent(vacation.googleCalendarEventId)}`,
        {
          method: 'PATCH',
          headers: {
            Authorization: `Bearer ${accessToken}`,
            'Content-Type': 'application/json; charset=utf-8'
          },
          body: JSON.stringify(eventBody)
        }
      );
      if (patchRes.ok) {
        const updated = await patchRes.json();
        await syncGoogleCalendar({ interactive: false });
        return { ok: true, eventId: updated.id || vacation.googleCalendarEventId, calendarId: targetCalId };
      }
      if (patchRes.status === 403) {
        return { ok: false, reason: 'scope-missing' };
      }
      if (patchRes.status !== 404 && patchRes.status !== 410) {
        return { ok: false, reason: 'http-error' };
      }
    }

    const postRes = await driveFetch(
      `${CALENDAR_API_BASE}/calendars/${encodeURIComponent(targetCalId)}/events`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json; charset=utf-8' },
        body: JSON.stringify(eventBody)
      }
    );
    const created = await postRes.json();
    await syncGoogleCalendar({ interactive: false });
    return { ok: true, eventId: created.id, calendarId: targetCalId };
  } catch (err) {
    if (isCalendarWriteScopeError(err)) {
      return { ok: false, reason: 'scope-missing' };
    }
    console.warn('[Calendar] Urlaubs-Sync fehlgeschlagen:', err);
    return { ok: false, reason: 'error', error: err?.message };
  }
}

/**
 * Erstellt, aktualisiert oder entfernt einen ganztägigen IHK-Prüfungstermin (AP1 / AP2) im Google Kalender.
 * @param {{
 *   examKey: 'ap1' | 'ap2',
 *   title: string,
 *   date: string,
 *   googleCalendarEventId?: string | null,
 *   googleCalendarId?: string | null
 * }} exam
 * @param {{ interactive?: boolean }} [options]
 */
export async function syncExamDateToGoogleCalendar(exam, { interactive = true } = {}) {
  if (!exam || !exam.examKey) {
    return { ok: false, reason: 'invalid' };
  }
  if (!state.connected || !state.clientId || !navigator.onLine) {
    return { ok: false, reason: 'offline-or-disconnected' };
  }

  const targetCalId = exam.googleCalendarId || state.calendarId || 'primary';
  const date = String(exam.date || '').trim();

  if (!date) {
    if (exam.googleCalendarEventId) {
      await deleteGoogleCalendarEvent(exam.googleCalendarEventId, targetCalId, { interactive });
      return { ok: true, deleted: true, eventId: null, calendarId: null };
    }
    return { ok: true, skipped: true, eventId: null, calendarId: null };
  }

  const eventBody = {
    summary: exam.title || (exam.examKey === 'ap1' ? 'IHK Abschlussprüfung Teil 1 (AP1)' : 'IHK Abschlussprüfung Teil 2 (AP2)'),
    description: 'Automatisch eingetragen vom FISI-Organizer (Ausbildungsfortschritt).',
    start: { date },
    end: { date: addDaysToIsoDate(date, 1) },
    extendedProperties: {
      private: {
        fisiApp: 'FISI-Organizer',
        fisiExamKey: exam.examKey
      }
    }
  };

  try {
    await ensureActiveToken({ interactive });

    if (exam.googleCalendarEventId) {
      const patchRes = await fetch(
        `${CALENDAR_API_BASE}/calendars/${encodeURIComponent(targetCalId)}/events/${encodeURIComponent(exam.googleCalendarEventId)}`,
        {
          method: 'PATCH',
          headers: {
            Authorization: `Bearer ${accessToken}`,
            'Content-Type': 'application/json; charset=utf-8'
          },
          body: JSON.stringify(eventBody)
        }
      );
      if (patchRes.ok) {
        const updated = await patchRes.json();
        await syncGoogleCalendar({ interactive: false });
        return { ok: true, eventId: updated.id || exam.googleCalendarEventId, calendarId: targetCalId };
      }
      if (patchRes.status === 403) {
        return { ok: false, reason: 'scope-missing' };
      }
      if (patchRes.status !== 404 && patchRes.status !== 410) {
        return { ok: false, reason: 'http-error' };
      }
    }

    const postRes = await driveFetch(
      `${CALENDAR_API_BASE}/calendars/${encodeURIComponent(targetCalId)}/events`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json; charset=utf-8' },
        body: JSON.stringify(eventBody)
      }
    );
    const created = await postRes.json();
    await syncGoogleCalendar({ interactive: false });
    return { ok: true, eventId: created.id, calendarId: targetCalId };
  } catch (err) {
    if (isCalendarWriteScopeError(err)) {
      return { ok: false, reason: 'scope-missing' };
    }
    console.warn('[Calendar] Prüfungstermin-Sync fehlgeschlagen:', err);
    return { ok: false, reason: 'error', error: err?.message };
  }
}

async function verifyFolderExists(folderId) {
  if (!folderId) return false;
  try {
    const res = await driveFetch(`${DRIVE_API_BASE}/files/${encodeURIComponent(folderId)}?fields=id,trashed,mimeType`);
    const meta = await res.json();
    return Boolean(
      meta &&
        meta.id === folderId &&
        !meta.trashed &&
        meta.mimeType === 'application/vnd.google-apps.folder'
    );
  } catch {
    return false;
  }
}

async function findOrCreateFolder(name, parentId = 'root') {
  const q = [
    `name = '${escapeDriveQueryValue(name)}'`,
    `mimeType = 'application/vnd.google-apps.folder'`,
    `'${escapeDriveQueryValue(parentId)}' in parents`,
    'trashed = false'
  ].join(' and ');

  const listUrl = `${DRIVE_API_BASE}/files?q=${encodeURIComponent(q)}&fields=files(id,name)&pageSize=5`;
  const listRes = await driveFetch(listUrl);
  const listData = await listRes.json();

  if (Array.isArray(listData.files) && listData.files.length > 0) {
    return listData.files[0].id;
  }

  const createRes = await driveFetch(`${DRIVE_API_BASE}/files?fields=id,name`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json; charset=utf-8' },
    body: JSON.stringify({
      name,
      mimeType: 'application/vnd.google-apps.folder',
      parents: [parentId]
    })
  });
  const created = await createRes.json();
  return created.id;
}

async function ensureDriveFolders() {
  const cached = await getSetting(SETTING_KEYS.FOLDER_IDS, null);
  if (cached?.rootId && cached?.filesId && cached?.backupsId) {
    const [okRoot, okFiles, okBackups] = await Promise.all([
      verifyFolderExists(cached.rootId),
      verifyFolderExists(cached.filesId),
      verifyFolderExists(cached.backupsId)
    ]);
    if (okRoot && okFiles && okBackups) {
      return cached;
    }
  }

  const rootId = await findOrCreateFolder(ROOT_FOLDER_NAME, 'root');
  const [filesId, backupsId] = await Promise.all([
    findOrCreateFolder(FILES_SUBFOLDER_NAME, rootId),
    findOrCreateFolder(BACKUPS_SUBFOLDER_NAME, rootId)
  ]);

  const folderIds = { rootId, filesId, backupsId };
  await setSetting(SETTING_KEYS.FOLDER_IDS, folderIds, { fromSync: true });
  return folderIds;
}

async function listFolderFiles(folderId, extraQuery = '') {
  const qParts = [`'${escapeDriveQueryValue(folderId)}' in parents`, 'trashed = false'];
  if (extraQuery) qParts.push(extraQuery);
  const url =
    `${DRIVE_API_BASE}/files?q=${encodeURIComponent(qParts.join(' and '))}` +
    `&fields=files(id,name,mimeType,size,createdTime,modifiedTime,appProperties)&orderBy=createdTime desc&pageSize=1000`;
  const res = await driveFetch(url);
  const data = await res.json();
  return Array.isArray(data.files) ? data.files : [];
}

async function uploadDriveMultipart({ name, parentId, mimeType, blob, existingFileId = null, appProperties = null }) {
  const boundary = `fisi_boundary_${Date.now()}_${Math.random().toString(36).slice(2)}`;
  const metadata = {
    name,
    mimeType: mimeType || blob.type || 'application/octet-stream'
  };
  if (!existingFileId && parentId) {
    metadata.parents = [parentId];
  }
  if (appProperties) {
    metadata.appProperties = appProperties;
  }

  const preamble =
    `--${boundary}\r\n` +
    `Content-Type: application/json; charset=UTF-8\r\n\r\n` +
    `${JSON.stringify(metadata)}\r\n` +
    `--${boundary}\r\n` +
    `Content-Type: ${metadata.mimeType}\r\n\r\n`;

  const closing = `\r\n--${boundary}--`;
  const bodyBlob = new Blob([preamble, blob, closing]);

  const url = existingFileId
    ? `${DRIVE_UPLOAD_BASE}/files/${encodeURIComponent(existingFileId)}?uploadType=multipart&fields=id,name,size,mimeType,modifiedTime`
    : `${DRIVE_UPLOAD_BASE}/files?uploadType=multipart&fields=id,name,size,mimeType,modifiedTime`;

  const res = await driveFetch(url, {
    method: existingFileId ? 'PATCH' : 'POST',
    headers: {
      'Content-Type': `multipart/related; boundary=${boundary}`
    },
    body: bodyBlob
  });

  return res.json();
}

async function readDriveJsonFile(fileId) {
  const res = await driveFetch(`${DRIVE_API_BASE}/files/${encodeURIComponent(fileId)}?alt=media`);
  const text = await res.text();
  if (!text.trim()) return null;
  return JSON.parse(text);
}

/**
 * Lädt eine Unterrichtsdatei direkt als Blob aus Google Drive herunter.
 * @param {string} driveFileId
 * @param {string} [fallbackMimeType]
 * @returns {Promise<Blob>}
 */
export async function downloadDriveFileBlob(driveFileId, fallbackMimeType = 'application/octet-stream') {
  if (!driveFileId) {
    throw new Error('Keine Google-Drive-Datei-ID vorhanden.');
  }
  if (!navigator.onLine) {
    throw new Error('Keine Internetverbindung zum Laden aus Google Drive.');
  }

  await ensureActiveToken({ interactive: true });
  const res = await driveFetch(`${DRIVE_API_BASE}/files/${encodeURIComponent(driveFileId)}?alt=media`);
  const blob = await res.blob();
  if (!blob.type && fallbackMimeType) {
    return new Blob([blob], { type: fallbackMimeType });
  }
  return blob;
}

/* =========================================================================
   Lesbare Dateinamen für FISI-Organizer/Dateien/
   ========================================================================= */

function sanitizeReadableFilename(rawName, fallbackBase = 'Datei') {
  const cleaned = String(rawName || '')
    .trim()
    .replace(/[\\/:*?"<>|]+/g, '_')
    .replace(/\s+/g, ' ');
  return cleaned || fallbackBase;
}

function buildReadableDriveName(desiredName, recordId, usedNames) {
  const clean = sanitizeReadableFilename(desiredName);
  const lower = clean.toLowerCase();
  if (!usedNames.has(lower)) {
    usedNames.add(lower);
    return clean;
  }

  const dotIdx = clean.lastIndexOf('.');
  const suffix = `_${String(recordId || '').slice(0, 6)}`;
  const disambiguated =
    dotIdx > 0 ? `${clean.slice(0, dotIdx)}${suffix}${clean.slice(dotIdx)}` : `${clean}${suffix}`;
  usedNames.add(disambiguated.toLowerCase());
  return disambiguated;
}

function stripBlobsForUnterlagenJson(records) {
  return records.map((rec) => {
    const copy = { ...rec };
    delete copy.blob;
    delete copy.offlineAvailable;
    if (Array.isArray(copy.attachments)) {
      copy.attachments = copy.attachments.map((att) => {
        const attCopy = { ...att };
        delete attCopy.blob;
        delete attCopy.offlineAvailable;
        return attCopy;
      });
    }
    return copy;
  });
}

/* =========================================================================
   Wöchentliches automatisches Komplett-Backup (alle 7 Tage, letzte 4 behalten)
   ========================================================================= */

async function maybeRunWeeklyBackup(backupsFolderId) {
  const existingBackups = await listFolderFiles(
    backupsFolderId,
    "mimeType = 'application/json'"
  );

  const localLastBackupMs = toTimestampMs(await getSetting(SETTING_KEYS.LAST_BACKUP_AT, null)) || 0;
  const remoteNewestMs =
    existingBackups.length > 0 ? toTimestampMs(existingBackups[0].createdTime) || 0 : 0;
  const latestBackupMs = Math.max(localLastBackupMs, remoteNewestMs);

  const nowMs = Date.now();
  const isDue = latestBackupMs === 0 || nowMs - latestBackupMs >= WEEKLY_BACKUP_INTERVAL_MS;

  if (!isDue) {
    if (remoteNewestMs > localLastBackupMs) {
      const iso = new Date(remoteNewestMs).toISOString();
      await setSetting(SETTING_KEYS.LAST_BACKUP_AT, iso, { fromSync: true });
      setDriveState({ lastBackupAt: iso });
    }
    return { created: false };
  }

  const backupPayload = await exportBackup();
  const backupBlob = new Blob([JSON.stringify(backupPayload, null, 2)], {
    type: 'application/json;charset=utf-8'
  });
  const fileName = `FISI-Organizer-Backup-${formatBackupDateSlug(new Date(nowMs))}.json`;

  await uploadDriveMultipart({
    name: fileName,
    parentId: backupsFolderId,
    mimeType: 'application/json',
    blob: backupBlob,
    appProperties: {
      fisiApp: 'FISI-Organizer',
      fisiRole: 'weekly-backup'
    }
  });

  // Nur die 4 neuesten Backups behalten – ältere automatisch löschen
  const updatedList = await listFolderFiles(backupsFolderId, "mimeType = 'application/json'");
  if (updatedList.length > MAX_WEEKLY_BACKUPS) {
    const toDelete = updatedList.slice(MAX_WEEKLY_BACKUPS);
    for (const oldFile of toDelete) {
      try {
        await driveFetch(`${DRIVE_API_BASE}/files/${encodeURIComponent(oldFile.id)}`, {
          method: 'DELETE'
        });
      } catch (err) {
        console.warn('[Drive] Altes Backup konnte nicht gelöscht werden:', oldFile.name, err);
      }
    }
  }

  const backupIso = nowIso();
  await setSetting(SETTING_KEYS.LAST_BACKUP_AT, backupIso, { fromSync: true });
  setDriveState({ lastBackupAt: backupIso });

  return { created: true, fileName };
}

/* =========================================================================
   Haupt-Synchronisation (ALLE Bereiche + Einstellungen + Wochen-Backup)
   ========================================================================= */

/**
 * Synchronisiert alle Bereiche (Berichtsheft, Unterlagen, Anleitungen, Tabellen, Glossar,
 * synchronisierbare Einstellungen inkl. Schnellnotizen & Urlaub sowie Dateien mit 25-MB-Regel)
 * live mit Google Drive und prüft das wöchentliche Komplett-Backup.
 * @param {{ interactive?: boolean }} [options]
 * @returns {Promise<{ ok: boolean, reason?: string }>}
 */
export async function syncWithGoogleDrive(options = {}) {
  const { interactive = false } = options;

  if (!state.connected || !state.clientId) {
    return { ok: false, reason: 'not-connected' };
  }

  if (!navigator.onLine) {
    setDriveState({ status: 'offline', errorMessage: null });
    return { ok: false, reason: 'offline' };
  }

  if (syncInProgress) {
    pendingSyncAfterCurrent = true;
    return { ok: false, reason: 'already-syncing' };
  }

  syncInProgress = true;
  pendingSyncAfterCurrent = false;
  setDriveState({ status: 'syncing', errorMessage: null });

  try {
    await ensureActiveToken({ interactive });

    const folders = await ensureDriveFolders();
    const [rootFiles, driveMediaFiles] = await Promise.all([
      listFolderFiles(folders.rootId),
      listFolderFiles(folders.filesId)
    ]);

    const rootFileByName = new Map(rootFiles.map((f) => [f.name, f]));
    const usedMediaNames = new Set(driveMediaFiles.map((f) => String(f.name || '').toLowerCase()));
    let anyLocalMutated = false;

    // 1. Alle 6 Fachbereiche synchronisieren (inkl. Papierkorb / deletedAt & Dateien/Anhänge)
    for (const storeConfig of SYNCED_DATA_STORES) {
      const { storeName, fileName, hasFiles, hasAttachments } = storeConfig;
      const existingRemoteFile = rootFileByName.get(fileName) || null;
      let remoteRecords = [];
      if (existingRemoteFile) {
        const parsed = await readDriveJsonFile(existingRemoteFile.id);
        if (parsed && Array.isArray(parsed.records)) {
          remoteRecords = parsed.records;
        }
      }

      const localRecords = await getAllRecords(storeName);
      const { merged, localChanged, remoteChanged } = mergeRecordsByUpdatedAt(
        localRecords,
        remoteRecords
      );

      let storeLocalMutated = localChanged;
      let storeRemoteMutated = remoteChanged;

      // Lokale Attachment-Blobs nach Merge bewahren, wenn remote gewonnen hat
      if (hasAttachments) {
        const localById = new Map(localRecords.map((r) => [r.id, r]));
        for (const rec of merged) {
          if (!Array.isArray(rec.attachments)) continue;
          const localRec = localById.get(rec.id);
          const localAttById = new Map(
            (Array.isArray(localRec?.attachments) ? localRec.attachments : []).map((a) => [a.id, a])
          );
          for (const att of rec.attachments) {
            if (!att) continue;
            const localAtt = localAttById.get(att.id);
            if (!(att.blob instanceof Blob) && localAtt?.blob instanceof Blob) {
              att.blob = localAtt.blob;
              att.offlineAvailable = true;
            }
          }
        }
      }

      // Binärdateien (Unterlagen & Anleitungen) mit 25-MB-Offline-Regel synchronisieren
      if (hasFiles) {
        for (const rec of merged) {
          if (rec.kind !== 'file' || rec.deletedAt !== null) continue;

          if (rec.blob instanceof Blob && !rec.driveFileId) {
            const readableName = buildReadableDriveName(
              rec.fileName || rec.title || 'Datei',
              rec.id,
              usedMediaNames
            );
            const uploaded = await uploadDriveMultipart({
              name: readableName,
              parentId: folders.filesId,
              mimeType: rec.mimeType || rec.blob.type || 'application/octet-stream',
              blob: rec.blob,
              appProperties: {
                fisiApp: 'FISI-Organizer',
                fisiStore: storeName,
                fisiRecordId: rec.id
              }
            });
            rec.driveFileId = uploaded.id;
            rec.driveFileName = uploaded.name || readableName;
            rec.offlineAvailable = true;
            storeLocalMutated = true;
            storeRemoteMutated = true;
          }

          if (rec.driveFileId && !(rec.blob instanceof Blob)) {
            const sizeBytes = Number(rec.fileSize) || 0;
            if (!isLargeDriveFile(sizeBytes)) {
              try {
                const downloadedBlob = await downloadDriveFileBlob(
                  rec.driveFileId,
                  rec.mimeType || 'application/octet-stream'
                );
                rec.blob = downloadedBlob;
                rec.offlineAvailable = true;
                storeLocalMutated = true;
              } catch (err) {
                console.warn('[Drive] Datei-Download fehlgeschlagen:', rec.fileName, err);
              }
            } else {
              rec.storageMode = 'on-demand-drive';
              rec.offlineAvailable = false;
            }
          }
        }
      }

      // Anhänge in Hausaufgaben ebenfalls mit Drive-Ordner Dateien/ synchronisieren
      if (hasAttachments) {
        for (const rec of merged) {
          if (rec.deletedAt !== null || !Array.isArray(rec.attachments)) continue;
          for (const att of rec.attachments) {
            if (!att) continue;
            if (att.blob instanceof Blob && !att.driveFileId) {
              const readableName = buildReadableDriveName(
                att.fileName || 'Anhang',
                att.id || rec.id,
                usedMediaNames
              );
              const uploaded = await uploadDriveMultipart({
                name: readableName,
                parentId: folders.filesId,
                mimeType: att.mimeType || att.blob.type || 'application/octet-stream',
                blob: att.blob,
                appProperties: {
                  fisiApp: 'FISI-Organizer',
                  fisiStore: storeName,
                  fisiRecordId: rec.id
                }
              });
              att.driveFileId = uploaded.id;
              att.driveFileName = uploaded.name || readableName;
              att.offlineAvailable = true;
              storeLocalMutated = true;
              storeRemoteMutated = true;
            }

            if (att.driveFileId && !(att.blob instanceof Blob)) {
              const sizeBytes = Number(att.fileSize) || 0;
              if (!isLargeDriveFile(sizeBytes)) {
                try {
                  const downloadedBlob = await downloadDriveFileBlob(
                    att.driveFileId,
                    att.mimeType || 'application/octet-stream'
                  );
                  att.blob = downloadedBlob;
                  att.offlineAvailable = true;
                  storeLocalMutated = true;
                } catch (err) {
                  console.warn('[Drive] Anhang-Download fehlgeschlagen:', att.fileName, err);
                }
              } else {
                att.offlineAvailable = false;
              }
            }
          }
        }
      }

      if (storeLocalMutated && merged.length > 0) {
        await applySyncedRecords(storeName, merged);
        anyLocalMutated = true;
      }

      if (storeRemoteMutated || !existingRemoteFile) {
        const remotePayload = {
          app: 'FISI-Organizer',
          store: storeName,
          syncedAt: nowIso(),
          records: hasFiles || hasAttachments ? stripBlobsForUnterlagenJson(merged) : merged
        };
        const jsonBlob = new Blob([JSON.stringify(remotePayload, null, 2)], {
          type: 'application/json;charset=utf-8'
        });
        await uploadDriveMultipart({
          name: fileName,
          parentId: folders.rootId,
          mimeType: 'application/json',
          blob: jsonBlob,
          existingFileId: existingRemoteFile?.id || null,
          appProperties: {
            fisiApp: 'FISI-Organizer',
            fisiRole: storeName
          }
        });
      }
    }

    // 2. Nutzerbezogene Einstellungen synchronisieren (Schnellnotizen, Urlaube, Quiz-Modus, Kalender-Auswahl)
    const existingSettingsFile = rootFileByName.get(SETTINGS_JSON_FILENAME) || null;
    let remoteSettings = [];
    if (existingSettingsFile) {
      const parsed = await readDriveJsonFile(existingSettingsFile.id);
      if (parsed && Array.isArray(parsed.records)) {
        remoteSettings = parsed.records.filter((r) => r && SYNCED_SETTING_KEYS.has(r.id));
      }
    }

    const allLocalSettings = await getAllRecords(STORES.SETTINGS);
    const localSyncSettings = allLocalSettings.filter((r) => r && SYNCED_SETTING_KEYS.has(r.id));
    const {
      merged: mergedSettings,
      localChanged: settingsLocalChanged,
      remoteChanged: settingsRemoteChanged
    } = mergeRecordsByUpdatedAt(localSyncSettings, remoteSettings, { preserveLocalBlobs: false });

    if (settingsLocalChanged && mergedSettings.length > 0) {
      await applySyncedRecords(STORES.SETTINGS, mergedSettings);
      anyLocalMutated = true;

      const syncedCalId = mergedSettings.find((s) => s.id === SETTING_KEYS.CALENDAR_ID)?.value;
      const syncedCalName = mergedSettings.find((s) => s.id === SETTING_KEYS.CALENDAR_NAME)?.value;
      const syncedWorkerUrl = mergedSettings.find((s) => s.id === SETTING_KEYS.TOKEN_WORKER_URL)?.value;
      const syncedWorkerSecret = mergedSettings.find((s) => s.id === SETTING_KEYS.TOKEN_WORKER_SECRET)?.value;
      const syncedPatch = {};
      if (syncedCalId) {
        syncedPatch.calendarId = syncedCalId;
        syncedPatch.calendarName = syncedCalName || state.calendarName;
      }
      if (typeof syncedWorkerUrl === 'string' && syncedWorkerUrl) {
        syncedPatch.tokenWorkerUrl = normalizeWorkerUrl(syncedWorkerUrl);
      }
      if (typeof syncedWorkerSecret === 'string' && syncedWorkerSecret) {
        syncedPatch.tokenWorkerSecret = syncedWorkerSecret.trim();
      }
      if (Object.keys(syncedPatch).length > 0) {
        setDriveState(syncedPatch);
      }
    }

    if (settingsRemoteChanged || !existingSettingsFile) {
      const settingsPayload = {
        app: 'FISI-Organizer',
        store: STORES.SETTINGS,
        syncedAt: nowIso(),
        records: mergedSettings
      };
      const settingsBlob = new Blob([JSON.stringify(settingsPayload, null, 2)], {
        type: 'application/json;charset=utf-8'
      });
      await uploadDriveMultipart({
        name: SETTINGS_JSON_FILENAME,
        parentId: folders.rootId,
        mimeType: 'application/json',
        blob: settingsBlob,
        existingFileId: existingSettingsFile?.id || null,
        appProperties: {
          fisiApp: 'FISI-Organizer',
          fisiRole: STORES.SETTINGS
        }
      });
    }

    // 3. Wöchentliches automatisches Komplett-Backup aller Bereiche (alle 7 Tage, letzte 4 behalten)
    await maybeRunWeeklyBackup(folders.backupsId);

    // 4. Google Kalender (nur lesend) ebenfalls aktualisieren – Fehler im Kalender blockieren Drive nicht
    await syncGoogleCalendar({ interactive: false });

    const syncIso = nowIso();
    await setSetting(SETTING_KEYS.LAST_SYNC_AT, syncIso, { fromSync: true });
    setDriveState({
      status: 'synced',
      lastSyncAt: syncIso,
      errorMessage: null
    });

    if (anyLocalMutated) {
      notifyRemoteDataUpdated();
    }

    return { ok: true };
  } catch (err) {
    if (!(err instanceof DriveAuthError)) {
      console.error('[Drive] Synchronisation fehlgeschlagen:', err);
    }
    if (!navigator.onLine || err?.message === 'Offline') {
      setDriveState({ status: 'offline', errorMessage: null });
      return { ok: false, reason: 'offline' };
    }
    if (err instanceof DriveAuthError) {
      setDriveState({
        status: 'auth-required',
        errorMessage: err.message
      });
      return { ok: false, reason: 'auth-required' };
    }
    setDriveState({
      status: 'error',
      errorMessage: err?.message || 'Unbekannter Fehler bei der Google-Drive-Synchronisation.'
    });
    return { ok: false, reason: 'error' };
  } finally {
    syncInProgress = false;
    if (pendingSyncAfterCurrent && state.connected && navigator.onLine) {
      pendingSyncAfterCurrent = false;
      scheduleAutoSync();
    }
  }
}

/* =========================================================================
   Öffentliche API für Einstellungen & App-Lifecycle
   ========================================================================= */

export async function saveGoogleClientId(clientId) {
  const trimmed = String(clientId || '').trim();
  await setSetting(SETTING_KEYS.CLIENT_ID, trimmed, { fromSync: true });
  setDriveState({ clientId: trimmed });
  return trimmed;
}

export async function saveTokenWorkerConfig({ url = '', secret = '' } = {}) {
  const cleanUrl = normalizeWorkerUrl(url);
  const cleanSecret = String(secret || '').trim();
  await Promise.all([
    setSetting(SETTING_KEYS.TOKEN_WORKER_URL, cleanUrl),
    setSetting(SETTING_KEYS.TOKEN_WORKER_SECRET, cleanSecret)
  ]);
  setDriveState({
    tokenWorkerUrl: cleanUrl,
    tokenWorkerSecret: cleanSecret
  });
  return { url: cleanUrl, secret: cleanSecret };
}

export async function testAndActivateTokenWorker({ url, secret } = {}) {
  const saved = await saveTokenWorkerConfig({ url, secret });
  if (!saved.url || !saved.secret) {
    return { ok: true, cleared: true };
  }
  if (!/^https?:\/\//i.test(saved.url)) {
    throw new Error('Bitte eine gültige Worker-URL (beginnend mit https://) eintragen.');
  }
  if (!navigator.onLine) {
    throw new Error('Verbindungstest nicht möglich – du bist aktuell offline.');
  }

  await requestAccessTokenFromWorker(saved.url, saved.secret);
  const profile = await fetchDriveUserProfile();
  const userEmail = profile?.emailAddress || profile?.displayName || state.userEmail || null;

  await Promise.all([
    setSetting(SETTING_KEYS.CONNECTED, true, { fromSync: true }),
    setSetting(SETTING_KEYS.USER_EMAIL, userEmail, { fromSync: true })
  ]);

  setDriveState({
    connected: true,
    userEmail,
    status: 'connected',
    errorMessage: null
  });

  await syncWithGoogleDrive({ interactive: false });
  return { ok: true, userEmail };
}

export async function connectGoogleDrive(clientIdOverride) {
  const overrideTrimmed =
    clientIdOverride !== undefined ? String(clientIdOverride || '').trim() : null;
  const clientId =
    overrideTrimmed !== null && overrideTrimmed !== state.clientId
      ? await saveGoogleClientId(overrideTrimmed)
      : overrideTrimmed !== null
        ? overrideTrimmed
        : state.clientId;

  if (!clientId) {
    throw new Error('Bitte zuerst eine Google OAuth Client-ID eintragen.');
  }
  if (!navigator.onLine) {
    setDriveState({ status: 'offline', errorMessage: 'Keine Internetverbindung.' });
    throw new Error('Verbindung nicht möglich – du bist aktuell offline.');
  }

  setDriveState({ status: 'connecting', errorMessage: null });

  try {
    await requestAccessToken({ clientId, prompt: 'consent' });
    const profile = await fetchDriveUserProfile();
    const userEmail = profile?.emailAddress || profile?.displayName || null;

    await Promise.all([
      setSetting(SETTING_KEYS.CONNECTED, true, { fromSync: true }),
      setSetting(SETTING_KEYS.USER_EMAIL, userEmail, { fromSync: true })
    ]);

    setDriveState({
      connected: true,
      userEmail,
      status: 'connected',
      errorMessage: null
    });

    await syncWithGoogleDrive({ interactive: false });
    return { connected: true, userEmail };
  } catch (err) {
    console.error('[Drive] Verbindung fehlgeschlagen:', err);
    setDriveState({
      status: navigator.onLine ? 'error' : 'offline',
      errorMessage: err?.message || 'Verbindung mit Google Drive fehlgeschlagen.'
    });
    throw err;
  }
}

export async function disconnectGoogleDrive() {
  if (autoSyncTimer) {
    window.clearTimeout(autoSyncTimer);
    autoSyncTimer = null;
  }

  const tokenToRevoke = accessToken;
  await clearTokenCache();

  if (tokenToRevoke && window.google?.accounts?.oauth2?.revoke) {
    try {
      window.google.accounts.oauth2.revoke(tokenToRevoke, () => {});
    } catch {
      // ignore revoke errors
    }
  }

  await Promise.all([
    setSetting(SETTING_KEYS.CONNECTED, false, { fromSync: true }),
    setSetting(SETTING_KEYS.USER_EMAIL, null, { fromSync: true }),
    setSetting(SETTING_KEYS.CALENDAR_LIST, [], { fromSync: true }),
    setSetting(SETTING_KEYS.CALENDAR_EVENTS, [], { fromSync: true }),
    setSetting(SETTING_KEYS.CALENDAR_LAST_SYNC_AT, null, { fromSync: true })
  ]);

  setDriveState({
    connected: false,
    userEmail: null,
    status: 'disconnected',
    errorMessage: null,
    calendars: [],
    calendarEvents: [],
    calendarLastSyncAt: null,
    calendarError: null
  });
}

export function scheduleAutoSync() {
  if (!state.connected || !state.clientId) return;
  if (!navigator.onLine) {
    setDriveState({ status: 'offline' });
    return;
  }

  if (autoSyncTimer) {
    window.clearTimeout(autoSyncTimer);
  }
  autoSyncTimer = window.setTimeout(() => {
    autoSyncTimer = null;
    syncWithGoogleDrive({ interactive: false });
  }, AUTO_SYNC_DEBOUNCE_MS);
}

export async function initGoogleDriveSync() {
  if (initialized) return;
  initialized = true;

  const [
    clientId,
    connected,
    userEmail,
    lastSyncAt,
    lastBackupAt,
    cachedToken,
    cachedExpiry,
    calendarId,
    calendarName,
    calendars,
    calendarEvents,
    calendarLastSyncAt,
    tokenWorkerUrl,
    tokenWorkerSecret
  ] = await Promise.all([
    getSetting(SETTING_KEYS.CLIENT_ID, DEFAULT_GOOGLE_CLIENT_ID),
    getSetting(SETTING_KEYS.CONNECTED, false),
    getSetting(SETTING_KEYS.USER_EMAIL, null),
    getSetting(SETTING_KEYS.LAST_SYNC_AT, null),
    getSetting(SETTING_KEYS.LAST_BACKUP_AT, null),
    getSetting(SETTING_KEYS.ACCESS_TOKEN, null),
    getSetting(SETTING_KEYS.TOKEN_EXPIRES_AT, 0),
    getSetting(SETTING_KEYS.CALENDAR_ID, 'primary'),
    getSetting(SETTING_KEYS.CALENDAR_NAME, 'Hauptkalender'),
    getSetting(SETTING_KEYS.CALENDAR_LIST, []),
    getSetting(SETTING_KEYS.CALENDAR_EVENTS, []),
    getSetting(SETTING_KEYS.CALENDAR_LAST_SYNC_AT, null),
    getSetting(SETTING_KEYS.TOKEN_WORKER_URL, ''),
    getSetting(SETTING_KEYS.TOKEN_WORKER_SECRET, '')
  ]);

  if (cachedToken && Number(cachedExpiry) > Date.now() + 60_000) {
    accessToken = cachedToken;
    tokenExpiresAt = Number(cachedExpiry);
  }

  let initialStatus = 'disconnected';
  if (connected) {
    if (!navigator.onLine) {
      initialStatus = 'offline';
    } else if (lastSyncAt) {
      initialStatus = 'synced';
    } else {
      initialStatus = 'connected';
    }
  }

  setDriveState({
    clientId: String(clientId || '').trim() || DEFAULT_GOOGLE_CLIENT_ID,
    connected: Boolean(connected),
    userEmail: userEmail || null,
    lastSyncAt: lastSyncAt || null,
    lastBackupAt: lastBackupAt || null,
    status: initialStatus,
    errorMessage: null,
    calendarId: calendarId || 'primary',
    calendarName: calendarName || 'Hauptkalender',
    calendars: Array.isArray(calendars) ? calendars : [],
    calendarEvents: Array.isArray(calendarEvents) ? calendarEvents : [],
    calendarLastSyncAt: calendarLastSyncAt || null,
    calendarError: null,
    tokenWorkerUrl: normalizeWorkerUrl(tokenWorkerUrl),
    tokenWorkerSecret: String(tokenWorkerSecret || '').trim()
  });

  // Auto-Sync (2,5 s Debounce) bei Änderungen in ALLEN Bereichen sowie synchronisierten Einstellungen
  subscribeDBChanges((event) => {
    if (event?.fromSync) return;
    const isSyncedStoreChange = SYNCED_STORE_SET.has(event?.storeName);
    const isSyncedSettingChange =
      event?.storeName === STORES.SETTINGS && SYNCED_SETTING_KEYS.has(event?.id);
    const isGlobalTrashOrImport =
      event?.type === 'empty-trash' ||
      event?.type === 'purge-expired' ||
      event?.type === 'import-backup';
    if (!isSyncedStoreChange && !isSyncedSettingChange && !isGlobalTrashOrImport) {
      return;
    }
    scheduleAutoSync();
  });

  // GIS-Skript im Hintergrund vorladen, damit ein späterer 1-Klick-Reconnect sofort synchron startet
  if (state.connected && navigator.onLine) {
    loadGoogleIdentityScript().catch(() => {});
  }

  const canSilentlySync = () => hasValidToken() || hasTokenWorkerConfigured();

  const triggerBackgroundPullIfReady = () => {
    if (document.visibilityState !== 'visible') return;
    if (!state.connected || !state.clientId || !navigator.onLine || syncInProgress) return;
    if (!canSilentlySync()) {
      if (state.status !== 'auth-required') {
        setDriveState({ status: 'auth-required', errorMessage: null });
      }
      return;
    }
    const lastMs = toTimestampMs(state.lastSyncAt) || 0;
    if (Date.now() - lastMs >= VISIBILITY_SYNC_MIN_GAP_MS) {
      syncWithGoogleDrive({ interactive: false });
    }
  };

  // Bei Rückkehr in den Tab oder ins Fenster (z. B. nach Moodle/PC-Wechsel) sofort synchronisieren
  document.addEventListener('visibilitychange', triggerBackgroundPullIfReady);
  window.addEventListener('focus', triggerBackgroundPullIfReady);

  // Regelmäßiger automatischer Hintergrund-Sync alle 2 Minuten bei offenem Tab
  window.setInterval(() => {
    if (document.visibilityState !== 'visible') return;
    if (!state.connected || !state.clientId || !navigator.onLine || syncInProgress) return;
    if (!canSilentlySync()) {
      if (state.status !== 'auth-required') {
        setDriveState({ status: 'auth-required', errorMessage: null });
      }
      return;
    }
    syncWithGoogleDrive({ interactive: false });
  }, PERIODIC_BACKGROUND_SYNC_MS);

  window.addEventListener('online', () => {
    if (state.connected) {
      setDriveState({ status: canSilentlySync() ? 'connected' : 'auth-required', errorMessage: null });
      if (canSilentlySync()) {
        syncWithGoogleDrive({ interactive: false });
      }
    }
  });

  window.addEventListener('offline', () => {
    if (state.connected) {
      setDriveState({ status: 'offline' });
    }
  });

  if (state.connected && state.clientId && navigator.onLine) {
    if (canSilentlySync()) {
      syncWithGoogleDrive({ interactive: false });
    } else {
      setDriveState({ status: 'auth-required', errorMessage: null });
    }
  }
}

export async function saveLargeFileOffline(recordId, storeName = STORES.UNTERLAGEN) {
  const record = await getRecord(storeName, recordId);
  if (!record || record.deletedAt !== null) {
    throw new Error('Datei nicht gefunden.');
  }
  if (!record.driveFileId) {
    throw new Error('Diese Datei ist noch nicht mit Google Drive verknüpft.');
  }

  const blob = await downloadDriveFileBlob(
    record.driveFileId,
    record.mimeType || 'application/octet-stream'
  );

  await applySyncedRecords(storeName, [
    {
      ...record,
      blob,
      fileSize: record.fileSize || blob.size,
      offlineAvailable: true
    }
  ]);

  return blob;
}

export async function releaseLargeFileOfflineCopy(recordId, storeName = STORES.UNTERLAGEN) {
  const record = await getRecord(storeName, recordId);
  if (!record || !record.driveFileId) {
    throw new Error('Datei kann erst freigegeben werden, nachdem sie auf Google Drive gesichert wurde.');
  }

  await applySyncedRecords(storeName, [
    {
      ...record,
      blob: null,
      offlineAvailable: false
    }
  ]);
}
