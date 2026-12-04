/**
 * Zentrale IndexedDB-Schicht für den FISI-Organizer.
 * - Kein localStorage (vorbereitet für PDFs, Fotos & Binärdaten in Phase 2–4).
 * - Einheitliche Metadaten in jedem Datensatz: id, createdAt, updatedAt, deletedAt.
 * - Vollständige Papierkorb-Verwaltung (Soft-Delete, Wiederherstellen, Endgültig löschen,
 *   Leeren, automatische 14-Tage-Bereinigung).
 * - Vollständiger JSON-Backup-Export & atomarer Restore inkl. Blob-Serialisierung.
 */

import {
  MS_PER_DAY,
  TRASH_RETENTION_DAYS,
  formatShortDateDE,
  normalizeBerichtsheftStatus,
  toTimestampMs
} from './date-utils.js';

export const DB_NAME = 'fisi-organizer-db';
export const DB_VERSION = 3;
export const BACKUP_APP_ID = 'FISI-Organizer';
export const BACKUP_SCHEMA_VERSION = 1;

export const STORES = Object.freeze({
  BERICHTSHEFT: 'berichtsheft',
  UNTERLAGEN: 'unterlagen',
  HAUSAUFGABEN: 'hausaufgaben',
  ANLEITUNGEN: 'anleitungen',
  EXCEL: 'excel',
  FREMDWOERTER: 'fremdwoerter',
  SETTINGS: 'settings'
});

export const CONTENT_STORES = Object.freeze([
  STORES.BERICHTSHEFT,
  STORES.UNTERLAGEN,
  STORES.HAUSAUFGABEN,
  STORES.ANLEITUNGEN,
  STORES.EXCEL,
  STORES.FREMDWOERTER
]);

export const ALL_STORES = Object.freeze([
  ...CONTENT_STORES,
  STORES.SETTINGS
]);

export const DEFAULT_SETTINGS = Object.freeze({
  quizModeEnabled: false
});

/**
 * Lokale/ephemere Einstellungs-Keys, die niemals in JSON-Backups exportiert werden sollten.
 */
const EXCLUDED_BACKUP_SETTING_KEYS = new Set([
  'googleDriveAccessToken',
  'googleDriveTokenExpiresAt'
]);

export const STORE_META = Object.freeze({
  [STORES.BERICHTSHEFT]: {
    label: 'Berichtsheft',
    shortLabel: 'Berichtsheft',
    getTitle(record) {
      if (record.title) return record.title;
      if (record.week && record.year) return `KW ${record.week} / ${record.year}`;
      if (record.weekKey) return `Bericht ${record.weekKey}`;
      return 'Berichtsheft-Eintrag';
    },
    getSubtitle(record) {
      const parts = [];
      if (record.startDate && record.endDate) {
        parts.push(`${formatShortDateDE(record.startDate)} – ${formatShortDateDE(record.endDate)}`);
      } else if (record.weekKey) {
        parts.push(record.weekKey);
      }
      if (record.status) {
        parts.push(normalizeBerichtsheftStatus(record.status));
      }
      return parts.join(' · ') || 'Wochenbericht';
    }
  },
  [STORES.UNTERLAGEN]: {
    label: 'Unterlagen',
    shortLabel: 'Unterlagen',
    getTitle(record) {
      return record.title || record.fileName || 'Unbenanntes Element';
    },
    getSubtitle(record) {
      if (record.kind === 'folder') {
        return 'Ordner';
      }
      if (record.kind === 'note') {
        const preview = String(record.content || '').trim();
        if (preview) {
          return `Notiz · ${preview.length > 70 ? `${preview.slice(0, 67)}…` : preview}`;
        }
        return 'Textnotiz';
      }
      const parts = ['Datei'];
      if (record.fileSize) {
        const kb = record.fileSize / 1024;
        const sizeStr =
          kb >= 1024
            ? `${(kb / 1024).toFixed(1).replace('.', ',')} MB`
            : `${Math.max(1, Math.round(kb))} KB`;
        parts.push(sizeStr);
      }
      if (record.storageMode === 'on-demand-drive') {
        parts.push('> 25 MB On-Demand');
      }
      return parts.join(' · ');
    }
  },
  [STORES.ANLEITUNGEN]: {
    label: 'Anleitungen',
    shortLabel: 'Anleitungen',
    getTitle(record) {
      return record.title || record.fileName || 'Unbenannte Anleitung';
    },
    getSubtitle(record) {
      if (record.kind === 'folder') {
        return 'Ordner';
      }
      if (record.kind === 'note') {
        const preview = String(record.content || '').trim();
        if (preview) {
          return `Notiz · ${preview.length > 70 ? `${preview.slice(0, 67)}…` : preview}`;
        }
        return 'Anleitung (Notiz)';
      }
      const parts = ['Datei'];
      if (record.fileSize) {
        const kb = record.fileSize / 1024;
        const sizeStr =
          kb >= 1024
            ? `${(kb / 1024).toFixed(1).replace('.', ',')} MB`
            : `${Math.max(1, Math.round(kb))} KB`;
        parts.push(sizeStr);
      }
      return parts.join(' · ');
    }
  },
  [STORES.HAUSAUFGABEN]: {
    label: 'Hausaufgaben',
    shortLabel: 'Hausaufgaben',
    getTitle(record) {
      return record.title || 'Unbenannte Hausaufgabe';
    },
    getSubtitle(record) {
      const parts = [];
      if (record.subject) parts.push(record.subject);
      if (record.dueDate) parts.push(`Fällig: ${formatShortDateDE(record.dueDate)}`);
      parts.push(record.completed ? 'Erledigt' : 'Offen');
      return parts.join(' · ');
    }
  },
  [STORES.EXCEL]: {
    label: 'Tabellen',
    shortLabel: 'Tabellen',
    getTitle(record) {
      return record.title || record.fileName || 'Unbenannte Tabelle';
    },
    getSubtitle(record) {
      if (record.kind === 'link') {
        const parts = ['Team-Link'];
        if (record.url) {
          try {
            parts.push(new URL(record.url).hostname.replace(/^www\./, ''));
          } catch {
            parts.push(record.url);
          }
        }
        return parts.join(' · ');
      }
      const parts = ['Eigene Tabelle'];
      if (Array.isArray(record.rows) && record.rows.length > 0) {
        const colCount = record.rows.reduce((m, r) => Math.max(m, Array.isArray(r) ? r.length : 0), 0);
        parts.push(`${record.rows.length} × ${colCount}`);
      }
      return parts.join(' · ');
    }
  },
  [STORES.FREMDWOERTER]: {
    label: 'Glossar',
    shortLabel: 'Glossar',
    getTitle(record) {
      return record.term || record.word || record.title || 'Unbenannter Begriff';
    },
    getSubtitle(record) {
      if (record.definition) {
        return record.definition.length > 90
          ? `${record.definition.slice(0, 87)}…`
          : record.definition;
      }
      return record.category || 'Fachbegriff';
    }
  }
});

let dbPromise = null;
const changeListeners = new Set();

/**
 * Erzeugt eine eindeutige Datensatz-ID (UUID v4).
 * @returns {string}
 */
export function generateId() {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  const bytes = new Uint8Array(16);
  if (typeof crypto !== 'undefined' && typeof crypto.getRandomValues === 'function') {
    crypto.getRandomValues(bytes);
  } else {
    for (let i = 0; i < 16; i += 1) {
      bytes[i] = Math.floor(Math.random() * 256);
    }
  }
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, '0'));
  return `${hex.slice(0, 4).join('')}-${hex.slice(4, 6).join('')}-${hex.slice(6, 8).join('')}-${hex.slice(8, 10).join('')}-${hex.slice(10, 16).join('')}`;
}

export function nowIso() {
  return new Date().toISOString();
}

/**
 * Registriert einen Listener für Datenbankänderungen (z. B. zur Aktualisierung des Papierkorb-Badges).
 * @param {(event: { type: string, storeName?: string }) => void} listener
 * @returns {() => void}
 */
export function subscribeDBChanges(listener) {
  changeListeners.add(listener);
  return () => changeListeners.delete(listener);
}

function notifyChange(event) {
  for (const listener of changeListeners) {
    try {
      listener(event);
    } catch (err) {
      console.error('[DB] Fehler in Change-Listener:', err);
    }
  }
}

function requestToPromise(request) {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error || new Error('IndexedDB-Anfrage fehlgeschlagen'));
  });
}

function transactionDone(tx) {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error || new Error('IndexedDB-Transaktion fehlgeschlagen'));
    tx.onabort = () => reject(tx.error || new Error('IndexedDB-Transaktion abgebrochen'));
  });
}

function assertValidStore(storeName, allowSettings = true) {
  const validList = allowSettings ? ALL_STORES : CONTENT_STORES;
  if (!validList.includes(storeName)) {
    throw new Error(`Ungültiger Object-Store: "${storeName}"`);
  }
}

/**
 * Öffnet (oder erstellt) die zentrale IndexedDB-Datenbank.
 * @returns {Promise<IDBDatabase>}
 */
export function openDB() {
  if (dbPromise) {
    return dbPromise;
  }

  dbPromise = new Promise((resolve, reject) => {
    if (typeof indexedDB === 'undefined') {
      reject(new Error('IndexedDB wird von diesem Browser nicht unterstützt.'));
      return;
    }

    const request = indexedDB.open(DB_NAME, DB_VERSION);

    request.onupgradeneeded = (event) => {
      const db = event.target.result;

      // 1. Berichtsheft (Phase 2)
      if (!db.objectStoreNames.contains(STORES.BERICHTSHEFT)) {
        const store = db.createObjectStore(STORES.BERICHTSHEFT, { keyPath: 'id' });
        store.createIndex('deletedAt', 'deletedAt', { unique: false });
        store.createIndex('updatedAt', 'updatedAt', { unique: false });
        store.createIndex('weekKey', 'weekKey', { unique: false });
      }

      // 2. Unterrichtsunterlagen inkl. PDF/Foto-Blobs (Phase 3)
      if (!db.objectStoreNames.contains(STORES.UNTERLAGEN)) {
        const store = db.createObjectStore(STORES.UNTERLAGEN, { keyPath: 'id' });
        store.createIndex('deletedAt', 'deletedAt', { unique: false });
        store.createIndex('updatedAt', 'updatedAt', { unique: false });
        store.createIndex('category', 'category', { unique: false });
      }

      // 2b. Hausaufgaben (Aufgaben, Checklisten-Unterpunkte & Anhänge)
      if (!db.objectStoreNames.contains(STORES.HAUSAUFGABEN)) {
        const store = db.createObjectStore(STORES.HAUSAUFGABEN, { keyPath: 'id' });
        store.createIndex('deletedAt', 'deletedAt', { unique: false });
        store.createIndex('updatedAt', 'updatedAt', { unique: false });
        store.createIndex('dueDate', 'dueDate', { unique: false });
      }

      // 2c. Betriebliche Anleitungen (Ordner, Notizen & Dateien)
      if (!db.objectStoreNames.contains(STORES.ANLEITUNGEN)) {
        const store = db.createObjectStore(STORES.ANLEITUNGEN, { keyPath: 'id' });
        store.createIndex('deletedAt', 'deletedAt', { unique: false });
        store.createIndex('updatedAt', 'updatedAt', { unique: false });
        store.createIndex('category', 'category', { unique: false });
      }

      // 3. Excel-Übersichten & Tabellen (Phase 3/4)
      if (!db.objectStoreNames.contains(STORES.EXCEL)) {
        const store = db.createObjectStore(STORES.EXCEL, { keyPath: 'id' });
        store.createIndex('deletedAt', 'deletedAt', { unique: false });
        store.createIndex('updatedAt', 'updatedAt', { unique: false });
        store.createIndex('category', 'category', { unique: false });
      }

      // 4. Fremdwörter & Abfrage-Fortschritt (Phase 4)
      if (!db.objectStoreNames.contains(STORES.FREMDWOERTER)) {
        const store = db.createObjectStore(STORES.FREMDWOERTER, { keyPath: 'id' });
        store.createIndex('deletedAt', 'deletedAt', { unique: false });
        store.createIndex('updatedAt', 'updatedAt', { unique: false });
        store.createIndex('category', 'category', { unique: false });
        store.createIndex('term', 'term', { unique: false });
      }

      // 5. Einstellungen (dauerhaft in IndexedDB statt localStorage)
      if (!db.objectStoreNames.contains(STORES.SETTINGS)) {
        const store = db.createObjectStore(STORES.SETTINGS, { keyPath: 'id' });
        store.createIndex('updatedAt', 'updatedAt', { unique: false });
      }
    };

    request.onsuccess = () => {
      const db = request.result;
      db.onversionchange = () => {
        db.close();
        dbPromise = null;
      };
      resolve(db);
    };

    request.onerror = () => {
      dbPromise = null;
      reject(request.error || new Error('IndexedDB konnte nicht geöffnet werden.'));
    };
  });

  return dbPromise;
}

/**
 * Normalisiert einen Datensatz, sodass id, createdAt, updatedAt und deletedAt immer sauber gesetzt sind.
 * @param {object} data
 * @param {{ preserveTimestamps?: boolean }} [options]
 */
function normalizeRecord(data, options = {}) {
  const now = nowIso();
  const normalized = {
    ...data,
    id: data?.id ? String(data.id) : generateId(),
    createdAt: data?.createdAt || now,
    updatedAt: options.preserveTimestamps && data?.updatedAt ? data.updatedAt : now,
    deletedAt: data?.deletedAt ?? null
  };
  return normalized;
}

/**
 * Speichert einen neuen oder aktualisierten Datensatz in einem Store.
 * @param {string} storeName
 * @param {object} data
 * @returns {Promise<object>}
 */
export async function saveRecord(storeName, data) {
  assertValidStore(storeName, true);
  const db = await openDB();
  const record = normalizeRecord(data);

  const tx = db.transaction(storeName, 'readwrite');
  tx.objectStore(storeName).put(record);
  await transactionDone(tx);

  notifyChange({ type: 'save', storeName, id: record.id });
  return record;
}

/**
 * Übernimmt synchronisierte Datensätze (z. B. aus Google Drive) atomar in einen Store,
 * behält Zeitstempel exakt bei und markiert das Change-Event mit fromSync=true,
 * damit kein erneuter Auto-Sync ausgelöst wird.
 * @param {string} storeName
 * @param {object[]} records
 * @returns {Promise<number>}
 */
export async function applySyncedRecords(storeName, records) {
  assertValidStore(storeName, true);
  if (!Array.isArray(records) || records.length === 0) return 0;

  const db = await openDB();
  const tx = db.transaction(storeName, 'readwrite');
  const store = tx.objectStore(storeName);

  for (const raw of records) {
    const normalized = normalizeRecord(raw, { preserveTimestamps: true });
    store.put(normalized);
  }

  await transactionDone(tx);
  notifyChange({ type: 'sync-apply', storeName, count: records.length, fromSync: true });
  return records.length;
}

/**
 * Liest einen einzelnen Datensatz per ID.
 * @param {string} storeName
 * @param {string} id
 * @returns {Promise<object | undefined>}
 */
export async function getRecord(storeName, id) {
  assertValidStore(storeName, true);
  const db = await openDB();
  const tx = db.transaction(storeName, 'readonly');
  return requestToPromise(tx.objectStore(storeName).get(id));
}

/**
 * Liest alle Datensätze (aktiv und gelöscht) eines Stores.
 * @param {string} storeName
 * @returns {Promise<object[]>}
 */
export async function getAllRecords(storeName) {
  assertValidStore(storeName, true);
  const db = await openDB();
  const tx = db.transaction(storeName, 'readonly');
  return requestToPromise(tx.objectStore(storeName).getAll());
}

/**
 * Liest alle aktiven (nicht gelöschten) Datensätze eines Inhalts-Stores.
 * @param {string} storeName
 * @returns {Promise<object[]>}
 */
export async function getActiveRecords(storeName) {
  assertValidStore(storeName, false);
  const all = await getAllRecords(storeName);
  return all
    .filter((item) => item && item.deletedAt === null)
    .sort((a, b) => (toTimestampMs(b.updatedAt) || 0) - (toTimestampMs(a.updatedAt) || 0));
}

/**
 * Verschiebt einen Datensatz in den Papierkorb (Soft-Delete via deletedAt-Zeitstempel).
 * @param {string} storeName
 * @param {string} id
 * @returns {Promise<object | null>}
 */
export async function softDeleteRecord(storeName, id) {
  assertValidStore(storeName, false);
  const db = await openDB();
  const tx = db.transaction(storeName, 'readwrite');
  const store = tx.objectStore(storeName);
  const existing = await requestToPromise(store.get(id));

  if (!existing) {
    return null;
  }

  const now = nowIso();
  const updated = {
    ...existing,
    deletedAt: now,
    updatedAt: now
  };
  store.put(updated);
  await transactionDone(tx);

  notifyChange({ type: 'soft-delete', storeName, id });
  return updated;
}

/**
 * Verschiebt mehrere Datensätze eines Stores atomar in den Papierkorb (z. B. Ordner inkl. Inhalt).
 * @param {string} storeName
 * @param {string[]} ids
 * @returns {Promise<number>}
 */
export async function softDeleteMany(storeName, ids) {
  assertValidStore(storeName, false);
  if (!Array.isArray(ids) || ids.length === 0) return 0;

  const db = await openDB();
  const tx = db.transaction(storeName, 'readwrite');
  const store = tx.objectStore(storeName);
  const now = nowIso();
  let deletedCount = 0;

  for (const id of ids) {
    const existing = await requestToPromise(store.get(id));
    if (existing && (existing.deletedAt === null || existing.deletedAt === undefined)) {
      store.put({
        ...existing,
        deletedAt: now,
        updatedAt: now
      });
      deletedCount += 1;
    }
  }

  await transactionDone(tx);
  if (deletedCount > 0) {
    notifyChange({ type: 'soft-delete-many', storeName, deletedCount });
  }
  return deletedCount;
}

/**
 * Stellt einen gelöschten Datensatz aus dem Papierkorb wieder her.
 * @param {string} storeName
 * @param {string} id
 * @returns {Promise<object | null>}
 */
export async function restoreRecord(storeName, id) {
  assertValidStore(storeName, false);
  const db = await openDB();
  const tx = db.transaction(storeName, 'readwrite');
  const store = tx.objectStore(storeName);
  const existing = await requestToPromise(store.get(id));

  if (!existing) {
    return null;
  }

  const originalDeletedAt = existing.deletedAt;
  const now = nowIso();
  const updated = {
    ...existing,
    deletedAt: null,
    updatedAt: now
  };
  store.put(updated);

  // Wird ein Unterlagen- oder Anleitungen-Ordner wiederhergestellt, werden gemeinsam gelöschte Unterelemente mitwiederhergestellt
  if (
    (storeName === STORES.UNTERLAGEN || storeName === STORES.ANLEITUNGEN) &&
    existing.kind === 'folder' &&
    originalDeletedAt
  ) {
    const allInStore = await requestToPromise(store.getAll());
    const queue = [existing.id];
    const restoredIds = new Set(queue);

    while (queue.length > 0) {
      const parentId = queue.shift();
      for (const item of allInStore) {
        if (
          item &&
          !restoredIds.has(item.id) &&
          item.parentId === parentId &&
          item.deletedAt === originalDeletedAt
        ) {
          restoredIds.add(item.id);
          store.put({
            ...item,
            deletedAt: null,
            updatedAt: now
          });
          if (item.kind === 'folder') {
            queue.push(item.id);
          }
        }
      }
    }
  }

  await transactionDone(tx);

  notifyChange({ type: 'restore', storeName, id });
  return updated;
}

/**
 * Löscht einen Datensatz endgültig aus IndexedDB.
 * @param {string} storeName
 * @param {string} id
 * @returns {Promise<void>}
 */
export async function hardDeleteRecord(storeName, id) {
  assertValidStore(storeName, false);
  const db = await openDB();
  const tx = db.transaction(storeName, 'readwrite');
  tx.objectStore(storeName).delete(id);
  await transactionDone(tx);

  notifyChange({ type: 'hard-delete', storeName, id });
}

/**
 * Liefert alle gelöschten Einträge aus sämtlichen Fachbereichen, absteigend nach deletedAt sortiert.
 * @returns {Promise<Array<{ storeName: string, record: object }>>}
 */
export async function getAllDeletedItems() {
  const db = await openDB();
  const tx = db.transaction(CONTENT_STORES, 'readonly');

  const perStore = await Promise.all(
    CONTENT_STORES.map(async (storeName) => {
      const records = await requestToPromise(tx.objectStore(storeName).getAll());
      return records
        .filter((record) => record && record.deletedAt !== null && record.deletedAt !== undefined)
        .map((record) => ({ storeName, record }));
    })
  );

  return perStore
    .flat()
    .sort((a, b) => (toTimestampMs(b.record.deletedAt) || 0) - (toTimestampMs(a.record.deletedAt) || 0));
}

/**
 * Leert den gesamten Papierkorb sofort (löscht alle Datensätze mit deletedAt !== null endgültig).
 * @returns {Promise<number>} Anzahl endgültig gelöschter Einträge
 */
export async function emptyTrash() {
  const db = await openDB();
  const tx = db.transaction(CONTENT_STORES, 'readwrite');
  let removedCount = 0;

  for (const storeName of CONTENT_STORES) {
    const store = tx.objectStore(storeName);
    const records = await requestToPromise(store.getAll());
    for (const record of records) {
      if (record && record.deletedAt !== null && record.deletedAt !== undefined) {
        store.delete(record.id);
        removedCount += 1;
      }
    }
  }

  await transactionDone(tx);
  if (removedCount > 0) {
    notifyChange({ type: 'empty-trash', removedCount });
  }
  return removedCount;
}

/**
 * Entfernt beim App-Start automatisch alle Einträge endgültig,
 * deren deletedAt älter als 14 Tage ist.
 * @param {number} [maxAgeDays=14]
 * @param {number} [nowMs=Date.now()]
 * @returns {Promise<{ purgedCount: number }>}
 */
export async function purgeExpiredTrash(maxAgeDays = TRASH_RETENTION_DAYS, nowMs = Date.now()) {
  const db = await openDB();
  const cutoffMs = nowMs - maxAgeDays * MS_PER_DAY;
  const tx = db.transaction(CONTENT_STORES, 'readwrite');
  let purgedCount = 0;

  for (const storeName of CONTENT_STORES) {
    const store = tx.objectStore(storeName);
    const records = await requestToPromise(store.getAll());
    for (const record of records) {
      if (record && record.deletedAt !== null && record.deletedAt !== undefined) {
        const deletedMs = toTimestampMs(record.deletedAt);
        if (deletedMs !== null && deletedMs < cutoffMs) {
          store.delete(record.id);
          purgedCount += 1;
        }
      }
    }
  }

  await transactionDone(tx);
  if (purgedCount > 0) {
    notifyChange({ type: 'purge-expired', purgedCount });
  }
  return { purgedCount };
}

/**
 * Liest eine Einstellung aus dem settings-Store in IndexedDB.
 * @template T
 * @param {string} key
 * @param {T} [fallback]
 * @returns {Promise<T>}
 */
export async function getSetting(key, fallback = DEFAULT_SETTINGS[key]) {
  const record = await getRecord(STORES.SETTINGS, key);
  if (record && record.deletedAt === null && Object.prototype.hasOwnProperty.call(record, 'value')) {
    return record.value;
  }
  return fallback;
}

/**
 * Speichert eine Einstellung dauerhaft in IndexedDB.
 * @param {string} key
 * @param {unknown} value
 * @param {{ fromSync?: boolean }} [options]
 * @returns {Promise<object>}
 */
export async function setSetting(key, value, options = {}) {
  const existing = await getRecord(STORES.SETTINGS, key);
  const now = nowIso();
  const record = {
    id: key,
    value,
    createdAt: existing?.createdAt || now,
    updatedAt: now,
    deletedAt: null
  };
  const db = await openDB();
  const tx = db.transaction(STORES.SETTINGS, 'readwrite');
  tx.objectStore(STORES.SETTINGS).put(record);
  await transactionDone(tx);

  notifyChange({
    type: 'save',
    storeName: STORES.SETTINGS,
    id: record.id,
    fromSync: Boolean(options.fromSync)
  });
  return record;
}

/**
 * Initialisiert fehlende Standard-Einstellungen (z. B. Abfrage-Modus = AUS).
 * @returns {Promise<void>}
 */
export async function ensureDefaultSettings() {
  for (const [key, defaultValue] of Object.entries(DEFAULT_SETTINGS)) {
    const existing = await getRecord(STORES.SETTINGS, key);
    if (!existing) {
      await setSetting(key, defaultValue);
    }
  }
}

/**
 * Aggregiert alle dynamischen Kennzahlen für die Startseite und Badges in einer Transaktion.
 * @param {string} currentWeekKey z. B. "2026-W49"
 */
export async function getDashboardSummary(currentWeekKey) {
  const db = await openDB();
  const tx = db.transaction(CONTENT_STORES, 'readonly');

  const [berichtsheftAll, unterlagenAll, hausaufgabenAll, anleitungenAll, excelAll, fremdwoerterAll] =
    await Promise.all([
      requestToPromise(tx.objectStore(STORES.BERICHTSHEFT).getAll()),
      requestToPromise(tx.objectStore(STORES.UNTERLAGEN).getAll()),
      requestToPromise(tx.objectStore(STORES.HAUSAUFGABEN).getAll()),
      requestToPromise(tx.objectStore(STORES.ANLEITUNGEN).getAll()),
      requestToPromise(tx.objectStore(STORES.EXCEL).getAll()),
      requestToPromise(tx.objectStore(STORES.FREMDWOERTER).getAll())
    ]);

  const splitActive = (list) => {
    let active = 0;
    let deleted = 0;
    for (const item of list) {
      if (!item) continue;
      if (item.deletedAt === null || item.deletedAt === undefined) {
        active += 1;
      } else {
        deleted += 1;
      }
    }
    return { active, deleted };
  };

  const bStats = splitActive(berichtsheftAll);
  const uStats = splitActive(unterlagenAll);
  const hStats = splitActive(hausaufgabenAll);
  const aStats = splitActive(anleitungenAll);
  const eStats = splitActive(excelAll);
  const fStats = splitActive(fremdwoerterAll);

  const nowDate = new Date();
  const todayIso = `${nowDate.getFullYear()}-${String(nowDate.getMonth() + 1).padStart(2, '0')}-${String(nowDate.getDate()).padStart(2, '0')}`;
  const soonDate = new Date(nowDate.getFullYear(), nowDate.getMonth(), nowDate.getDate() + 3);
  const soonIso = `${soonDate.getFullYear()}-${String(soonDate.getMonth() + 1).padStart(2, '0')}-${String(soonDate.getDate()).padStart(2, '0')}`;

  let hwOpen = 0;
  let hwCompleted = 0;
  let hwOverdue = 0;
  let hwDueSoon = 0;
  let hwUrgentList = [];

  for (const hw of hausaufgabenAll) {
    if (!hw || (hw.deletedAt !== null && hw.deletedAt !== undefined)) continue;
    if (hw.completed) {
      hwCompleted += 1;
    } else {
      hwOpen += 1;
      if (hw.dueDate) {
        if (hw.dueDate < todayIso) {
          hwOverdue += 1;
          hwUrgentList.push(hw);
        } else if (hw.dueDate <= soonIso) {
          hwDueSoon += 1;
          hwUrgentList.push(hw);
        }
      }
    }
  }
  hwUrgentList.sort((a, b) => String(a.dueDate || '').localeCompare(String(b.dueDate || '')));

  const countLibraryBreakdown = (list) => {
    let files = 0;
    let notes = 0;
    let folders = 0;
    for (const item of list) {
      if (!item || (item.deletedAt !== null && item.deletedAt !== undefined)) continue;
      if (item.kind === 'folder') folders += 1;
      else if (item.kind === 'note') notes += 1;
      else files += 1;
    }
    return { files, notes, folders };
  };

  const uBreakdown = countLibraryBreakdown(unterlagenAll);
  const aBreakdown = countLibraryBreakdown(anleitungenAll);

  let excelLinks = 0;
  let excelSheets = 0;
  for (const item of excelAll) {
    if (!item || (item.deletedAt !== null && item.deletedAt !== undefined)) continue;
    if (item.kind === 'link') excelLinks += 1;
    else excelSheets += 1;
  }

  const currentWeekEntry =
    berichtsheftAll.find(
      (entry) =>
        entry &&
        (entry.deletedAt === null || entry.deletedAt === undefined) &&
        entry.weekKey === currentWeekKey
    ) || null;

  return {
    currentWeekEntry,
    counts: {
      berichtsheft: bStats.active,
      unterlagen: uBreakdown.files,
      hausaufgaben: hStats.active,
      anleitungen: aBreakdown.files + aBreakdown.notes,
      excel: excelLinks + excelSheets,
      fremdwoerter: fStats.active
    },
    unterlagenDetails: {
      files: uBreakdown.files,
      notes: uBreakdown.notes,
      folders: uBreakdown.folders,
      total: uStats.active
    },
    hausaufgabenDetails: {
      open: hwOpen,
      completed: hwCompleted,
      overdue: hwOverdue,
      dueSoon: hwDueSoon,
      nextDue: hwUrgentList[0] || null,
      total: hStats.active
    },
    anleitungenDetails: {
      files: aBreakdown.files,
      notes: aBreakdown.notes,
      folders: aBreakdown.folders,
      total: aStats.active
    },
    excelDetails: {
      links: excelLinks,
      sheets: excelSheets,
      total: excelLinks + excelSheets
    },
    trashCount:
      bStats.deleted + uStats.deleted + hStats.deleted + aStats.deleted + eStats.deleted + fStats.deleted,
    totalActive:
      bStats.active + uStats.active + hStats.active + aStats.active + eStats.active + fStats.active
  };
}

/* =========================================================================
   Backup Export & Restore (inkl. rekursiver Blob-Serialisierung für PDFs/Fotos)
   ========================================================================= */

function blobToBase64(blob) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const result = String(reader.result || '');
      const commaIdx = result.indexOf(',');
      resolve(commaIdx >= 0 ? result.slice(commaIdx + 1) : result);
    };
    reader.onerror = () => reject(reader.error || new Error('Blob konnte nicht gelesen werden.'));
    reader.readAsDataURL(blob);
  });
}

function base64ToBlob(base64, mimeType = 'application/octet-stream') {
  const binaryString = atob(base64);
  const len = binaryString.length;
  const bytes = new Uint8Array(len);
  for (let i = 0; i < len; i += 1) {
    bytes[i] = binaryString.charCodeAt(i);
  }
  return new Blob([bytes], { type: mimeType });
}

async function serializeForBackup(value) {
  if (value instanceof Blob) {
    const base64 = await blobToBase64(value);
    return {
      __fisiBlob: true,
      type: value.type || 'application/octet-stream',
      name: typeof value.name === 'string' ? value.name : undefined,
      base64
    };
  }
  if (Array.isArray(value)) {
    return Promise.all(value.map((item) => serializeForBackup(item)));
  }
  if (value !== null && typeof value === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      out[k] = await serializeForBackup(v);
    }
    return out;
  }
  return value;
}

function deserializeFromBackup(value) {
  if (Array.isArray(value)) {
    return value.map((item) => deserializeFromBackup(item));
  }
  if (value !== null && typeof value === 'object') {
    if (value.__fisiBlob === true && typeof value.base64 === 'string') {
      return base64ToBlob(value.base64, value.type || 'application/octet-stream');
    }
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      out[k] = deserializeFromBackup(v);
    }
    return out;
  }
  return value;
}

/**
 * Exportiert alle IndexedDB-Stores als strukturiertes JSON-Backup-Objekt.
 * @returns {Promise<object>}
 */
export async function exportBackup() {
  const db = await openDB();
  const tx = db.transaction(ALL_STORES, 'readonly');

  const rawStores = {};
  await Promise.all(
    ALL_STORES.map(async (storeName) => {
      const list = await requestToPromise(tx.objectStore(storeName).getAll());
      rawStores[storeName] =
        storeName === STORES.SETTINGS
          ? list.filter((item) => item && !EXCLUDED_BACKUP_SETTING_KEYS.has(item.id))
          : list;
    })
  );

  // Blobs erst nach Ende der IDB-Transaktion asynchron serialisieren
  const serializedStores = {};
  for (const storeName of ALL_STORES) {
    serializedStores[storeName] = await serializeForBackup(rawStores[storeName]);
  }

  return {
    app: BACKUP_APP_ID,
    schemaVersion: BACKUP_SCHEMA_VERSION,
    exportedAt: nowIso(),
    stores: serializedStores
  };
}

/**
 * Validiert eine eingelesene Backup-Struktur vor der Wiederherstellung.
 * @param {unknown} raw
 * @returns {{ valid: boolean, error?: string, summary?: object }}
 */
export function validateBackup(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { valid: false, error: 'Die Datei enthält kein gültiges JSON-Objekt.' };
  }

  if (raw.app !== BACKUP_APP_ID) {
    return { valid: false, error: 'Die Datei stammt nicht aus dem FISI-Organizer.' };
  }

  if (typeof raw.schemaVersion !== 'number' || raw.schemaVersion > BACKUP_SCHEMA_VERSION) {
    return {
      valid: false,
      error: `Nicht unterstützte Backup-Version (${String(raw.schemaVersion)}).`
    };
  }

  if (!raw.stores || typeof raw.stores !== 'object' || Array.isArray(raw.stores)) {
    return { valid: false, error: 'Im Backup fehlt der Bereich "stores".' };
  }

  const counts = {};
  let totalContent = 0;
  let totalTrash = 0;

  for (const storeName of ALL_STORES) {
    const entries = raw.stores[storeName];
    if (entries !== undefined && !Array.isArray(entries)) {
      return {
        valid: false,
        error: `Ungültiges Format im Bereich "${storeName}".`
      };
    }

    const list = entries || [];
    for (const item of list) {
      if (!item || typeof item !== 'object' || !item.id) {
        return {
          valid: false,
          error: `Mindestens ein Datensatz in "${storeName}" besitzt keine gültige ID.`
        };
      }
    }

    if (CONTENT_STORES.includes(storeName)) {
      const active = list.filter((i) => i.deletedAt === null || i.deletedAt === undefined).length;
      const deleted = list.length - active;
      counts[storeName] = { active, deleted, total: list.length };
      totalContent += active;
      totalTrash += deleted;
    } else {
      counts[storeName] = { total: list.length };
    }
  }

  return {
    valid: true,
    summary: {
      exportedAt: raw.exportedAt || null,
      schemaVersion: raw.schemaVersion,
      counts,
      totalContent,
      totalTrash
    }
  };
}

/**
 * Stellt ein validiertes Backup atomar in IndexedDB wieder her.
 * @param {object} backupData
 * @returns {Promise<{ restoredTotal: number }>}
 */
export async function importBackup(backupData) {
  const check = validateBackup(backupData);
  if (!check.valid) {
    throw new Error(check.error || 'Ungültiges Backup.');
  }

  // Alle Datensätze (inkl. Blobs) vor Beginn der Transaktion deserialisieren & normalisieren
  const preparedStores = {};
  let restoredTotal = 0;

  for (const storeName of ALL_STORES) {
    const rawList = Array.isArray(backupData.stores[storeName]) ? backupData.stores[storeName] : [];
    preparedStores[storeName] = rawList.map((entry) => {
      const deserialized = deserializeFromBackup(entry);
      return normalizeRecord(deserialized, { preserveTimestamps: true });
    });
    restoredTotal += preparedStores[storeName].length;
  }

  const db = await openDB();
  const tx = db.transaction(ALL_STORES, 'readwrite');

  for (const storeName of ALL_STORES) {
    const store = tx.objectStore(storeName);
    store.clear();
    for (const record of preparedStores[storeName]) {
      store.put(record);
    }
  }

  await transactionDone(tx);
  await ensureDefaultSettings();

  notifyChange({ type: 'import-backup', restoredTotal });
  return { restoredTotal };
}
