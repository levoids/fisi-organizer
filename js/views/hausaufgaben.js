/**
 * Hausaufgaben-Bereich:
 * - Titel, Beschreibung, Fach/Lernfeld (inkl. „Betrieb“), Fälligkeitsdatum (Deadline) & Priorität
 * - Checklisten-Unterpunkte direkt auf der Karte abhakbar
 * - Datei- und Foto-Anhänge (mit Vorschau & Google-Drive-Sync)
 * - Einfache Checkbox: Offene Aufgaben oben, Erledigte unten einklappbar
 */

import {
  STORES,
  getActiveRecords,
  saveRecord,
  softDeleteRecord
} from '../db.js';
import {
  MS_PER_DAY,
  formatShortDateDE,
  parseIsoDate,
  pluralizeDE
} from '../date-utils.js';
import {
  downloadBlobFile,
  formatFileSizeDE,
  openFilePreviewModal
} from '../media-utils.js';
import {
  deleteGoogleCalendarEvent,
  downloadDriveFileBlob,
  getDriveState,
  syncHomeworkToGoogleCalendar
} from '../google-drive.js';
import { ICONS, escapeHtml, preserveScrollDuring, showConfirmDialog, showToast } from '../ui.js';

export const HOMEWORK_PRIORITIES = Object.freeze(['Normal', 'Wichtig', 'Dringend']);

const PRIORITY_RANK = Object.freeze({
  Dringend: 0,
  Wichtig: 1,
  Normal: 2
});

const SUBJECT_PRESETS = Object.freeze([
  'Betrieb',
  'Lernfeld 1',
  'Lernfeld 2',
  'Lernfeld 3',
  'Lernfeld 4',
  'Lernfeld 5',
  'Lernfeld 6',
  'Lernfeld 7',
  'Lernfeld 8',
  'Lernfeld 9',
  'Lernfeld 10',
  'Lernfeld 11',
  'Lernfeld 12',
  'WSK',
  'Englisch',
  'Deutsch'
]);

const OVERDUE_FILTER_KEY = '__overdue__';
const COMPLETED_FILTER_KEY = '__completed__';

const TASK_TYPES = Object.freeze(['Abgabe', 'Übung', 'Quiz / Test', 'Klausur / Test']);
const TASK_TYPE_ORDER = Object.freeze({
  Abgabe: 0,
  'Übung': 1,
  'Quiz / Test': 2,
  'Klausur / Test': 3
});
const TASK_TYPE_PLURAL = Object.freeze({
  Abgabe: 'Abgaben',
  'Übung': 'Übungen',
  'Quiz / Test': 'Quiz & Tests',
  'Klausur / Test': 'Klausuren & Tests'
});
const TASK_TYPE_CSS = Object.freeze({
  Abgabe: 'abgabe',
  'Übung': 'uebung',
  'Quiz / Test': 'quiz',
  'Klausur / Test': 'klausur'
});

const CANONICAL_LS_NAMES = Object.freeze({
  '1.1': 'LS01.1: Unternehmen erkunden & präsentieren',
  '2.1': 'LS02.1: Einfache IT-Geräte vergleichen',
  '2.2': 'LS02.2: Angebot für IT-Komplettsystem',
  '3W1': 'LS03W.1: Kundenaufträge planen',
  '3.1': 'LS03W.1: Kundenaufträge planen',
  '4.1': 'LS04.1: Schutzbedarfsanalyse',
  '5.1': 'LS05.1: Hello World',
  '5.2': 'LS05.2: Fahrkartenautomat'
});

function inferLernsituation(raw) {
  const explicit = typeof raw.lernsituation === 'string' ? raw.lernsituation.trim() : '';
  if (explicit) return explicit;
  const title = String(raw.title || '');
  const subject = String(raw.subject || '');
  const m = title.toUpperCase().match(/\bLS\s*0?(\d+W?\.?\d+)\b/);
  if (m) {
    const code = m[1].replace(/^0+(\d)/, '$1').replace('W.', 'W');
    if (CANONICAL_LS_NAMES[code]) return CANONICAL_LS_NAMES[code];
    return `LS${code}`;
  }
  const low = title.toLowerCase();
  if (/klausur|klassenarbeit|\blek\b|test 1|test 2/i.test(low)) return 'Tests & Klausuren';
  if (subject === 'Lernfeld 1') return CANONICAL_LS_NAMES['1.1'];
  if (subject === 'Lernfeld 3') return CANONICAL_LS_NAMES['3W1'];
  if (subject === 'Lernfeld 4') return CANONICAL_LS_NAMES['4.1'];
  return 'Allgemein';
}

function inferTaskType(raw) {
  const explicit = typeof raw.taskType === 'string' ? raw.taskType.trim() : '';
  if (TASK_TYPES.includes(explicit)) return explicit;
  const low = String(raw.title || '').toLowerCase();
  if (/klausur|klassenarbeit|\blek\b|class test/i.test(low)) return 'Klausur / Test';
  if (/selbsttest|übung|lückentext|vocabulary/i.test(low)) return 'Übung';
  if (/quiz|test/i.test(low)) return 'Quiz / Test';
  return 'Abgabe';
}

// Direkte OSZ-IMT Moodle-Kurslinks je Fach (gelbe Abgabenkurse + grüne Lernkurse)
const MOODLE_COURSE_SHORTCUTS = Object.freeze({
  all: [
    { label: 'Moodle Dashboard', url: 'https://moodle.oszimt.de/my/', kind: 'modul' }
  ],
  Englisch: [
    { label: 'Kurs: FI-C65_EN_12', url: 'https://moodle.oszimt.de/course/view.php?id=8700', kind: 'abgabe' }
  ],
  'Lernfeld 1': [
    { label: 'Abgabenkurs LF1', url: 'https://moodle.oszimt.de/course/view.php?id=8542', kind: 'abgabe' },
    { label: 'LS01.1: Unternehmen erkunden', url: 'https://moodle.oszimt.de/course/view.php?id=6067', kind: 'aufgabe' }
  ],
  'Lernfeld 2': [
    { label: 'Abgabenkurs LF2', url: 'https://moodle.oszimt.de/course/view.php?id=8532', kind: 'abgabe' },
    { label: 'LS02.1: IT-Geräte vergleichen', url: 'https://moodle.oszimt.de/course/view.php?id=8311', kind: 'aufgabe' },
    { label: 'LS02.2: Angebot IT-System', url: 'https://moodle.oszimt.de/course/view.php?id=8313', kind: 'aufgabe' }
  ],
  'Lernfeld 3': [
    { label: 'Abgabenkurs LF3-W', url: 'https://moodle.oszimt.de/course/view.php?id=8559', kind: 'abgabe' },
    { label: 'LF3 Test- & KLA-Kurs', url: 'https://moodle.oszimt.de/course/view.php?id=8668', kind: 'abgabe' },
    { label: 'LF03-Kurs (IT Brandt)', url: 'https://moodle.oszimt.de/course/view.php?id=7471', kind: 'modul' },
    { label: 'LS3W1: Kundenaufträge planen', url: 'https://moodle.oszimt.de/course/view.php?id=7874', kind: 'aufgabe' }
  ],
  'Lernfeld 4': [
    { label: 'Abgabenkurs LF4', url: 'https://moodle.oszimt.de/course/view.php?id=8660', kind: 'abgabe' },
    { label: 'LS04.1: Schutzbedarfsanalyse', url: 'https://moodle.oszimt.de/course/view.php?id=7913', kind: 'aufgabe' }
  ],
  'Lernfeld 5': [
    { label: 'Abgabenkurs LF5', url: 'https://moodle.oszimt.de/course/view.php?id=8413', kind: 'abgabe' },
    { label: 'LS05.1: Hello World', url: 'https://moodle.oszimt.de/course/view.php?id=3810', kind: 'aufgabe' },
    { label: 'LS05.2: Fahrkartenautomat', url: 'https://moodle.oszimt.de/course/view.php?id=3990', kind: 'aufgabe' }
  ],
  WSK: [
    { label: 'Kurs: FI-C65_WSK_12', url: 'https://moodle.oszimt.de/course/view.php?id=8829', kind: 'abgabe' }
  ]
});

function isHomeworkOverdue(hw, todayIso) {
  return Boolean(hw && !hw.completed && hw.dueDate && hw.dueDate < todayIso);
}

let searchQuery = '';
let selectedSubjectFilter = 'all';
let completedDrawerOpen = false;
const expandedHomeworkIds = new Set();
// Alle Fach-/Lernfeld-Gruppen & Lernsituationen starten beim Öffnen der App immer zugeklappt
const expandedSubjectGroups = new Set();
const expandedLernsituations = new Set();

const hasAnyExpandedGroups = () => expandedSubjectGroups.size > 0 || expandedLernsituations.size > 0;

const HW_AWAY_AUTO_COLLAPSE_MS = 15 * 60 * 1000; // 15 Min. außerhalb des Hausaufgaben-Menüs
const HW_IN_VIEW_AUTO_COLLAPSE_MS = 60 * 60 * 1000; // 60 Min. durchgehend im Hausaufgaben-Menü

let hwInViewCloseTimer = null;
let hwAwayCloseTimer = null;
let hwLeftViewAt = null;
let hwLastActivityAt = null;
let hwActiveCollapseAllFn = null;
let hwVisibilityHandler = null;

function clearHomeworkAutoCollapseTimers() {
  if (hwInViewCloseTimer !== null) {
    window.clearTimeout(hwInViewCloseTimer);
    hwInViewCloseTimer = null;
  }
  if (hwAwayCloseTimer !== null) {
    window.clearTimeout(hwAwayCloseTimer);
    hwAwayCloseTimer = null;
  }
}

function scheduleHomeworkInViewAutoClose(delayMs = HW_IN_VIEW_AUTO_COLLAPSE_MS) {
  if (hwInViewCloseTimer !== null) {
    window.clearTimeout(hwInViewCloseTimer);
    hwInViewCloseTimer = null;
  }
  if (!hasAnyExpandedGroups()) return;
  const safeDelay = Math.max(50, delayMs);
  hwInViewCloseTimer = window.setTimeout(() => {
    hwInViewCloseTimer = null;
    if (typeof hwActiveCollapseAllFn === 'function') {
      hwActiveCollapseAllFn();
    } else {
      expandedSubjectGroups.clear();
      expandedLernsituations.clear();
      hwLastActivityAt = null;
    }
  }, safeDelay);
}

function scheduleHomeworkAwayAutoClose() {
  if (hwInViewCloseTimer !== null) {
    window.clearTimeout(hwInViewCloseTimer);
    hwInViewCloseTimer = null;
  }
  if (!hasAnyExpandedGroups()) {
    hwLeftViewAt = null;
    return;
  }
  if (hwLeftViewAt === null) {
    hwLeftViewAt = Date.now();
  }
  if (hwAwayCloseTimer !== null) {
    window.clearTimeout(hwAwayCloseTimer);
    hwAwayCloseTimer = null;
  }
  const elapsed = Date.now() - hwLeftViewAt;
  const remaining = Math.max(0, HW_AWAY_AUTO_COLLAPSE_MS - elapsed);
  hwAwayCloseTimer = window.setTimeout(() => {
    hwAwayCloseTimer = null;
    hwLeftViewAt = null;
    hwLastActivityAt = null;
    if (typeof hwActiveCollapseAllFn === 'function') {
      hwActiveCollapseAllFn();
    } else {
      expandedSubjectGroups.clear();
      expandedLernsituations.clear();
    }
  }, remaining);
}

function noteHomeworkGroupActivity() {
  if (!hasAnyExpandedGroups()) {
    clearHomeworkAutoCollapseTimers();
    hwLastActivityAt = null;
    hwLeftViewAt = null;
    return;
  }
  hwLastActivityAt = Date.now();
  hwLeftViewAt = null;
  if (document.visibilityState === 'visible') {
    scheduleHomeworkInViewAutoClose(HW_IN_VIEW_AUTO_COLLAPSE_MS);
  }
}

function cleanHomeworkDisplayTitle(rawTitle) {
  return String(rawTitle || '')
    .replace(/[👤👥💬✍️⏱️🕑🌈✨]/gu, '')
    .replace(/\bca\.\s*\d+\s*min\.?/gi, '')
    .replace(/\b\d+\s*min\.?/gi, '')
    .replace(/\s*\/\s*$/g, '')
    .replace(/\s{2,}/g, ' ')
    .trim() || String(rawTitle || '');
}

function getTodayIso() {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

function normalizeHomework(raw) {
  return {
    ...raw,
    title: String(raw.title || '').trim() || 'Unbenannte Hausaufgabe',
    description: typeof raw.description === 'string' ? raw.description : '',
    subject: typeof raw.subject === 'string' ? raw.subject.trim() : '',
    lernsituation: inferLernsituation(raw),
    taskType: inferTaskType(raw),
    dueDate: typeof raw.dueDate === 'string' ? raw.dueDate.trim() : '',
    priority: HOMEWORK_PRIORITIES.includes(raw.priority) ? raw.priority : 'Normal',
    completed: Boolean(raw.completed),
    completedAt: raw.completedAt || null,
    syncToCalendar: raw.syncToCalendar !== false,
    googleCalendarEventId: raw.googleCalendarEventId || null,
    googleCalendarId: raw.googleCalendarId || null,
    subtasks: Array.isArray(raw.subtasks)
      ? raw.subtasks
          .filter((s) => s && typeof s.text === 'string' && s.text.trim())
          .map((s) => ({
            id: s.id || `st_${Math.random().toString(36).slice(2, 8)}`,
            text: s.text.trim(),
            done: Boolean(s.done)
          }))
      : [],
    links: Array.isArray(raw.links)
      ? raw.links
          .filter((l) => l && typeof l.url === 'string' && /^https?:\/\//i.test(l.url.trim()))
          .map((l) => ({
            id: l.id || `lnk_${Math.random().toString(36).slice(2, 8)}`,
            label: String(l.label || '').trim() || l.url.trim(),
            url: l.url.trim(),
            kind: ['abgabe', 'aufgabe', 'modul', 'link'].includes(l.kind) ? l.kind : 'link'
          }))
      : [],
    attachments: Array.isArray(raw.attachments)
      ? raw.attachments.filter((a) => a && a.fileName)
      : []
  };
}

function getDeadlineInfo(dueDate, completed, todayIso) {
  if (!dueDate) return null;
  if (completed) {
    return { label: `Fällig ${formatShortDateDE(dueDate)}`, tone: 'muted' };
  }
  const dueMs = parseIsoDate(dueDate)?.getTime();
  const todayMs = parseIsoDate(todayIso)?.getTime();
  if (!dueMs || !todayMs) {
    return { label: `Fällig ${formatShortDateDE(dueDate)}`, tone: 'normal' };
  }
  const diffDays = Math.round((dueMs - todayMs) / MS_PER_DAY);
  if (diffDays < 0) {
    return {
      label: `Überfällig · ${formatShortDateDE(dueDate)}`,
      tone: 'danger'
    };
  }
  if (diffDays === 0) {
    return { label: 'Heute fällig', tone: 'warning' };
  }
  if (diffDays === 1) {
    return { label: `Morgen · ${formatShortDateDE(dueDate)}`, tone: 'warning' };
  }
  if (diffDays <= 3) {
    return { label: `In ${diffDays} Tagen · ${formatShortDateDE(dueDate)}`, tone: 'warning' };
  }
  return { label: `Fällig ${formatShortDateDE(dueDate)}`, tone: 'normal' };
}

function sortOpenHomework(list) {
  return [...list].sort((a, b) => {
    const aTime = String(a.uploadedAt || a.createdAt || '');
    const bTime = String(b.uploadedAt || b.createdAt || '');
    if (aTime !== bTime) {
      return aTime.localeCompare(bTime);
    }
    const aOrder = Number(a.moodleOrder) || 0;
    const bOrder = Number(b.moodleOrder) || 0;
    if (aOrder !== bOrder) {
      return aOrder - bOrder;
    }
    return String(a.title || '').localeCompare(String(b.title || ''), 'de');
  });
}

function sortCompletedHomework(list) {
  return [...list].sort((a, b) =>
    String(b.completedAt || b.updatedAt || '').localeCompare(String(a.completedAt || a.updatedAt || ''))
  );
}

async function openAttachmentPreview(att) {
  if (!att) return;
  try {
    let blob = att.blob instanceof Blob ? att.blob : null;
    if (!blob && att.driveFileId) {
      showToast(`Lade „${att.fileName}“ aus Google Drive…`, { tone: 'info', duration: 2000 });
      blob = await downloadDriveFileBlob(att.driveFileId, att.mimeType || 'application/octet-stream');
    }
    if (!(blob instanceof Blob)) {
      showToast('Anhang ist lokal noch nicht verfügbar.', { tone: 'warning' });
      return;
    }
    openFilePreviewModal({
      fileName: att.fileName,
      mimeType: att.mimeType || blob.type || 'application/octet-stream',
      fileSize: att.fileSize || blob.size,
      blob,
      onDownload: () => downloadBlobFile(blob, att.fileName)
    });
  } catch (err) {
    console.error('[Hausaufgaben] Anhang öffnen fehlgeschlagen:', err);
    showToast(err?.message || 'Anhang konnte nicht geöffnet werden.', { tone: 'danger' });
  }
}

/* =========================================================================
   Modal: Hausaufgabe erstellen / bearbeiten
   ========================================================================= */

function openHomeworkModal({ item = null, defaultSubject = '', onSaved, onDeleted }) {
  const root = document.getElementById('modal-root');
  if (!root) return;

  const isEdit = Boolean(item);
  const previouslyFocused = document.activeElement;

  let draftTitle = item?.title || '';
  let draftSubject = item?.subject || defaultSubject || '';
  let draftLernsituation = item?.lernsituation || '';
  let draftTaskType = TASK_TYPES.includes(item?.taskType) ? item.taskType : 'Abgabe';
  let draftDueDate = item?.dueDate || '';
  let draftPriority = item?.priority || 'Normal';
  let draftDescription = item?.description || '';
  let draftSubtasks = (item?.subtasks || []).map((s) => ({ ...s }));
  let draftLinks = (item?.links || []).map((l) => ({ ...l }));
  let draftAttachments = (item?.attachments || []).map((a) => ({ ...a }));

  const backdrop = document.createElement('div');
  backdrop.className = 'modal-backdrop';

  const renderDynamicLists = () => {
    const subtasksHost = backdrop.querySelector('#hw-modal-subtasks');
    if (subtasksHost) {
      subtasksHost.innerHTML =
        draftSubtasks.length === 0
          ? '<p class="hw-modal-empty-hint">Noch keine Unterpunkte – optional Schritte hinzufügen.</p>'
          : draftSubtasks
              .map(
                (st, idx) => `
                  <div class="hw-modal-subtask">
                    <label class="hw-modal-subtask__label">
                      <input type="checkbox" data-draft-st-toggle="${idx}" ${st.done ? 'checked' : ''}>
                      <span class="${st.done ? 'is-done' : ''}">${escapeHtml(st.text)}</span>
                    </label>
                    <button
                      type="button"
                      class="vacation-panel__close"
                      data-draft-st-remove="${idx}"
                      aria-label="Unterpunkt entfernen"
                    >×</button>
                  </div>
                `
              )
              .join('');
    }

    const linksHost = backdrop.querySelector('#hw-modal-links');
    if (linksHost) {
      linksHost.innerHTML =
        draftLinks.length === 0
          ? ''
          : draftLinks
              .map(
                (lnk, idx) => `
                  <span class="hw-link-chip hw-link-chip--${escapeHtml(lnk.kind || 'link')}">
                    <a href="${escapeHtml(lnk.url)}" target="_blank" rel="noopener noreferrer" class="hw-link-chip__anchor">
                      <span class="hw-link-chip__dot" aria-hidden="true"></span>
                      <span>${escapeHtml(lnk.label)}</span>
                    </a>
                    <button
                      type="button"
                      class="hw-attachment-chip__remove"
                      data-draft-link-remove="${idx}"
                      aria-label="Link entfernen"
                    >×</button>
                  </span>
                `
              )
              .join('');
    }

    const attHost = backdrop.querySelector('#hw-modal-attachments');
    if (attHost) {
      attHost.innerHTML =
        draftAttachments.length === 0
          ? ''
          : draftAttachments
              .map(
                (att, idx) => `
                  <span class="hw-attachment-chip">
                    <button type="button" class="hw-attachment-chip__open" data-draft-att-open="${idx}">
                      ${escapeHtml(att.fileName)}
                      ${att.fileSize ? `<span class="hw-attachment-chip__size">${escapeHtml(formatFileSizeDE(att.fileSize))}</span>` : ''}
                    </button>
                    <button
                      type="button"
                      class="hw-attachment-chip__remove"
                      data-draft-att-remove="${idx}"
                      aria-label="Anhang entfernen"
                    >×</button>
                  </span>
                `
              )
              .join('');
    }
  };

  backdrop.innerHTML = `
    <form class="modal-dialog modal-dialog--homework" role="dialog" aria-modal="true" aria-labelledby="hw-modal-title">
      <div class="preview-modal__header">
        <div>
          <h2 id="hw-modal-title" class="modal-dialog__title">
            ${isEdit ? 'Hausaufgabe bearbeiten' : 'Neue Hausaufgabe'}
          </h2>
          <p class="preview-modal__subtitle">
            Aufgabe, Fach/Lernfeld (oder Betrieb), Deadline, Checkliste und Anhänge.
          </p>
        </div>
        <button type="button" class="btn btn--ghost btn--sm" data-hw-close>Schließen</button>
      </div>

      <div class="hw-modal-body">
        <div class="form-field">
          <label class="form-label" for="hw-title">Titel</label>
          <input
            type="text"
            id="hw-title"
            class="form-control"
            required
            autocomplete="off"
            value="${escapeHtml(draftTitle)}"
          >
        </div>

        <div class="hw-modal-grid">
          <div class="form-field">
            <div class="hw-subject-label-row">
              <label class="form-label" for="hw-subject">Fach / Lernfeld</label>
              <button type="button" class="hw-quick-subject-btn" id="btn-hw-quick-betrieb">Betrieb</button>
            </div>
            <input
              type="text"
              id="hw-subject"
              class="form-control"
              list="hw-subject-presets"
              autocomplete="off"
              value="${escapeHtml(draftSubject)}"
            >
            <datalist id="hw-subject-presets">
              ${SUBJECT_PRESETS.map((s) => `<option value="${escapeHtml(s)}"></option>`).join('')}
            </datalist>
          </div>

          <div class="form-field">
            <label class="form-label" for="hw-lernsituation">Lernsituation</label>
            <input
              type="text"
              id="hw-lernsituation"
              class="form-control"
              autocomplete="off"
              value="${escapeHtml(draftLernsituation)}"
            >
          </div>

          <div class="form-field">
            <label class="form-label" for="hw-task-type">Typ</label>
            <select id="hw-task-type" class="form-control">
              ${TASK_TYPES.map(
                (t) => `<option value="${escapeHtml(t)}" ${draftTaskType === t ? 'selected' : ''}>${escapeHtml(t)}</option>`
              ).join('')}
            </select>
          </div>

          <div class="form-field">
            <label class="form-label" for="hw-due">Fälligkeitsdatum</label>
            <input
              type="date"
              id="hw-due"
              class="form-control"
              value="${escapeHtml(draftDueDate)}"
            >
          </div>

          <div class="form-field">
            <label class="form-label" for="hw-priority">Priorität</label>
            <select id="hw-priority" class="form-control">
              ${HOMEWORK_PRIORITIES.map(
                (p) => `<option value="${p}" ${p === draftPriority ? 'selected' : ''}>${p}</option>`
              ).join('')}
            </select>
          </div>
        </div>

        <div class="form-field">
          <label class="hw-calendar-toggle">
            <input
              type="checkbox"
              id="hw-sync-calendar"
              ${item ? (item.syncToCalendar !== false ? 'checked' : '') : 'checked'}
            >
            <span>
              Automatisch in Google Kalender eintragen
              <span class="hw-calendar-toggle__hint">(sobald Fälligkeitsdatum gesetzt &amp; Google verbunden ist)</span>
            </span>
          </label>
        </div>

        <div class="form-field">
          <label class="form-label" for="hw-desc">Beschreibung (optional)</label>
          <textarea
            id="hw-desc"
            class="form-control"
            rows="3"
          >${escapeHtml(draftDescription)}</textarea>
        </div>

        <div class="form-field">
          <label class="form-label" for="hw-new-subtask">Checklisten-Unterpunkte</label>
          <div class="hw-subtask-add-row">
            <input
              type="text"
              id="hw-new-subtask"
              class="form-control form-control--sm"
              autocomplete="off"
            >
            <button type="button" class="btn btn--secondary btn--sm" id="btn-hw-add-subtask">
              ${ICONS.plus}
              <span>Hinzufügen</span>
            </button>
          </div>
          <div class="hw-modal-subtasks" id="hw-modal-subtasks"></div>
        </div>

        <div class="form-field">
          <label class="form-label" for="hw-new-link-url">Links (optional, z. B. Moodle-Abgabe / Fachmodul)</label>
          <div class="hw-link-add-row">
            <input
              type="text"
              id="hw-new-link-label"
              class="form-control form-control--sm"
              autocomplete="off"
            >
            <input
              type="url"
              id="hw-new-link-url"
              class="form-control form-control--sm"
              autocomplete="off"
            >
            <button type="button" class="btn btn--secondary btn--sm" id="btn-hw-add-link">
              ${ICONS.plus}
              <span>Link</span>
            </button>
          </div>
          <div class="hw-link-list" id="hw-modal-links"></div>
        </div>

        <div class="form-field">
          <div class="hw-subject-label-row">
            <label class="form-label">Datei- oder Foto-Anhänge</label>
            <button type="button" class="btn btn--secondary btn--sm" id="btn-hw-add-file">
              ${ICONS.upload}
              <span>Datei / Foto anhängen</span>
            </button>
            <input type="file" id="input-hw-files" class="sr-only-input" multiple>
          </div>
          <div class="hw-attachment-list" id="hw-modal-attachments"></div>
        </div>
      </div>

      <div class="modal-dialog__actions modal-dialog__actions--split">
        <div>
          ${
            isEdit
              ? `<button type="button" class="btn btn--danger btn--sm" data-hw-delete>${ICONS.papierkorb}<span>In Papierkorb</span></button>`
              : ''
          }
        </div>
        <div class="modal-dialog__actions-right">
          <button type="button" class="btn btn--secondary" data-hw-close>Abbrechen</button>
          <button type="submit" class="btn btn--primary">Speichern</button>
        </div>
      </div>
    </form>
  `;

  root.innerHTML = '';
  root.appendChild(backdrop);
  renderDynamicLists();

  const form = backdrop.querySelector('form');
  const titleInput = backdrop.querySelector('#hw-title');
  const subjectInput = backdrop.querySelector('#hw-subject');
  const dueInput = backdrop.querySelector('#hw-due');
  const prioSelect = backdrop.querySelector('#hw-priority');
  const syncCalCb = backdrop.querySelector('#hw-sync-calendar');
  const descInput = backdrop.querySelector('#hw-desc');
  const newSubtaskInput = backdrop.querySelector('#hw-new-subtask');
  const addSubtaskBtn = backdrop.querySelector('#btn-hw-add-subtask');
  const newLinkLabelInput = backdrop.querySelector('#hw-new-link-label');
  const newLinkUrlInput = backdrop.querySelector('#hw-new-link-url');
  const addLinkBtn = backdrop.querySelector('#btn-hw-add-link');
  const fileBtn = backdrop.querySelector('#btn-hw-add-file');
  const fileInput = backdrop.querySelector('#input-hw-files');
  const quickBetriebBtn = backdrop.querySelector('#btn-hw-quick-betrieb');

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

  const pushSubtaskFromInput = () => {
    const text = String(newSubtaskInput?.value || '').trim();
    if (!text) return;
    draftSubtasks.push({
      id: `st_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
      text,
      done: false
    });
    newSubtaskInput.value = '';
    renderDynamicLists();
    newSubtaskInput.focus();
  };

  if (addSubtaskBtn) {
    addSubtaskBtn.addEventListener('click', pushSubtaskFromInput);
  }
  if (newSubtaskInput) {
    newSubtaskInput.addEventListener('keydown', (ev) => {
      if (ev.key === 'Enter') {
        ev.preventDefault();
        pushSubtaskFromInput();
      }
    });
  }

  const pushLinkFromInputs = () => {
    let rawUrl = String(newLinkUrlInput?.value || '').trim();
    if (!rawUrl) return;
    if (!/^https?:\/\//i.test(rawUrl)) {
      rawUrl = `https://${rawUrl}`;
    }
    const label = String(newLinkLabelInput?.value || '').trim() || rawUrl.replace(/^https?:\/\//i, '').slice(0, 40);
    draftLinks.push({
      id: `lnk_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
      label,
      url: rawUrl,
      kind: 'link'
    });
    if (newLinkLabelInput) newLinkLabelInput.value = '';
    if (newLinkUrlInput) newLinkUrlInput.value = '';
    renderDynamicLists();
  };

  if (addLinkBtn) {
    addLinkBtn.addEventListener('click', pushLinkFromInputs);
  }
  if (newLinkUrlInput) {
    newLinkUrlInput.addEventListener('keydown', (ev) => {
      if (ev.key === 'Enter') {
        ev.preventDefault();
        pushLinkFromInputs();
      }
    });
  }

  if (quickBetriebBtn && subjectInput) {
    quickBetriebBtn.addEventListener('click', () => {
      subjectInput.value = 'Betrieb';
      subjectInput.focus();
    });
  }

  const appendFilesToDraft = (fileList) => {
    const files = Array.from(fileList || []);
    if (files.length === 0) return;
    for (const f of files) {
      draftAttachments.push({
        id: `att_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
        fileName: f.name || 'Anhang',
        mimeType: f.type || 'application/octet-stream',
        fileSize: f.size || 0,
        blob: f,
        offlineAvailable: true
      });
    }
    renderDynamicLists();
  };

  if (fileBtn && fileInput) {
    fileBtn.addEventListener('click', () => {
      fileInput.value = '';
      fileInput.click();
    });
    fileInput.addEventListener('change', () => {
      appendFilesToDraft(fileInput.files);
    });
  }

  // Drag & Drop direkt ins Hausaufgaben-Modal
  if (form) {
    let modalDragDepth = 0;
    const hasFiles = (ev) =>
      Boolean(ev.dataTransfer && Array.from(ev.dataTransfer.types || []).includes('Files'));
    form.addEventListener('dragenter', (ev) => {
      if (!hasFiles(ev)) return;
      ev.preventDefault();
      modalDragDepth += 1;
      form.classList.add('is-drag-over');
    });
    form.addEventListener('dragover', (ev) => {
      if (!hasFiles(ev)) return;
      ev.preventDefault();
      if (ev.dataTransfer) ev.dataTransfer.dropEffect = 'copy';
    });
    form.addEventListener('dragleave', (ev) => {
      if (!hasFiles(ev)) return;
      modalDragDepth = Math.max(0, modalDragDepth - 1);
      if (modalDragDepth === 0) form.classList.remove('is-drag-over');
    });
    form.addEventListener('drop', (ev) => {
      if (!hasFiles(ev)) return;
      ev.preventDefault();
      modalDragDepth = 0;
      form.classList.remove('is-drag-over');
      if (ev.dataTransfer?.files?.length) {
        appendFilesToDraft(ev.dataTransfer.files);
        showToast(
          `${pluralizeDE(ev.dataTransfer.files.length, 'Anhang', 'Anhänge')} hinzugefügt.`,
          { tone: 'success', duration: 1800 }
        );
      }
    });
  }

  backdrop.addEventListener('change', (ev) => {
    const toggleCb = ev.target.closest('[data-draft-st-toggle]');
    if (toggleCb) {
      const idx = Number(toggleCb.dataset.draftStToggle);
      if (draftSubtasks[idx]) {
        draftSubtasks[idx].done = toggleCb.checked;
        renderDynamicLists();
      }
    }
  });

  backdrop.addEventListener('click', (ev) => {
    if (ev.target === backdrop || ev.target.closest('[data-hw-close]')) {
      close();
      return;
    }

    const rmStBtn = ev.target.closest('[data-draft-st-remove]');
    if (rmStBtn) {
      const idx = Number(rmStBtn.dataset.draftStRemove);
      draftSubtasks.splice(idx, 1);
      renderDynamicLists();
      return;
    }

    const rmLinkBtn = ev.target.closest('[data-draft-link-remove]');
    if (rmLinkBtn) {
      const idx = Number(rmLinkBtn.dataset.draftLinkRemove);
      draftLinks.splice(idx, 1);
      renderDynamicLists();
      return;
    }

    const rmAttBtn = ev.target.closest('[data-draft-att-remove]');
    if (rmAttBtn) {
      const idx = Number(rmAttBtn.dataset.draftAttRemove);
      draftAttachments.splice(idx, 1);
      renderDynamicLists();
      return;
    }

    const openAttBtn = ev.target.closest('[data-draft-att-open]');
    if (openAttBtn) {
      const idx = Number(openAttBtn.dataset.draftAttOpen);
      if (draftAttachments[idx]) {
        openAttachmentPreview(draftAttachments[idx]);
      }
      return;
    }

    if (ev.target.closest('[data-hw-delete]') && item) {
      close();
      window.setTimeout(async () => {
        const confirmed = await showConfirmDialog({
          title: `Hausaufgabe „${item.title}“ löschen?`,
          message:
            'Der Eintrag wird in den Papierkorb verschoben und kann dort innerhalb von 14 Tagen wiederhergestellt werden.',
          confirmText: 'In den Papierkorb',
          cancelText: 'Abbrechen',
          destructive: true
        });
        if (!confirmed) return;
        await softDeleteRecord(STORES.HAUSAUFGABEN, item.id);
        if (item.googleCalendarEventId) {
          deleteGoogleCalendarEvent(item.googleCalendarEventId, item.googleCalendarId).catch(() => {});
        }
        showToast('Hausaufgabe in den Papierkorb verschoben.', { tone: 'info' });
        if (onDeleted) await onDeleted();
      }, 170);
    }
  });

  form.addEventListener('submit', async (ev) => {
    ev.preventDefault();
    const title = titleInput.value.trim();
    if (!title) {
      titleInput.focus();
      return;
    }

    // Falls noch Text im Unterpunkt-Feld steht, direkt mit übernehmen
    const pendingSubtask = String(newSubtaskInput?.value || '').trim();
    if (pendingSubtask) {
      draftSubtasks.push({
        id: `st_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
        text: pendingSubtask,
        done: false
      });
    }

    const pendingLinkUrl = String(newLinkUrlInput?.value || '').trim();
    if (pendingLinkUrl) {
      pushLinkFromInputs();
    }

    const syncToCalendar = syncCalCb ? syncCalCb.checked : true;
    const dueDate = dueInput.value.trim();
    const lsInput = backdrop.querySelector('#hw-lernsituation');
    const typeSelect = backdrop.querySelector('#hw-task-type');

    try {
      const saved = await saveRecord(STORES.HAUSAUFGABEN, {
        ...(item || {}),
        title,
        subject: subjectInput.value.trim(),
        lernsituation: String(lsInput?.value || '').trim(),
        taskType: TASK_TYPES.includes(typeSelect?.value) ? typeSelect.value : 'Abgabe',
        dueDate,
        priority: prioSelect.value,
        description: descInput.value.trim(),
        completed: item ? Boolean(item.completed) : false,
        completedAt: item ? item.completedAt || null : null,
        syncToCalendar,
        googleCalendarEventId: item?.googleCalendarEventId || null,
        googleCalendarId: item?.googleCalendarId || null,
        subtasks: draftSubtasks,
        links: draftLinks,
        attachments: draftAttachments
      });
      close();

      // Automatischer Abgleich mit Google Kalender (falls verbunden)
      const ds = getDriveState();
      if (ds.connected && navigator.onLine && ((syncToCalendar && dueDate) || saved.googleCalendarEventId)) {
        const calRes = await syncHomeworkToGoogleCalendar(saved);
        if (calRes.ok) {
          if (
            calRes.eventId !== saved.googleCalendarEventId ||
            calRes.calendarId !== saved.googleCalendarId
          ) {
            await saveRecord(STORES.HAUSAUFGABEN, {
              ...saved,
              googleCalendarEventId: calRes.eventId || null,
              googleCalendarId: calRes.calendarId || null
            });
          }
          showToast(
            calRes.deleted
              ? 'Hausaufgabe gespeichert (aus Google Kalender entfernt).'
              : isEdit
                ? 'Hausaufgabe & Google Kalender aktualisiert.'
                : 'Hausaufgabe gespeichert & in Google Kalender eingetragen.',
            { tone: 'success' }
          );
        } else if (calRes.reason === 'scope-missing') {
          showToast(
            'Hausaufgabe lokal gespeichert. Für Google Kalender bitte in den Einstellungen einmal „Trennen“ & „Mit Google verbinden“ klicken.',
            { tone: 'warning', duration: 6000 }
          );
        } else {
          showToast(isEdit ? 'Hausaufgabe aktualisiert.' : 'Hausaufgabe gespeichert.', { tone: 'success' });
        }
      } else {
        showToast(isEdit ? 'Hausaufgabe aktualisiert.' : 'Hausaufgabe gespeichert.', { tone: 'success' });
      }

      if (onSaved) await onSaved();
    } catch (err) {
      console.error('[Hausaufgaben] Speichern fehlgeschlagen:', err);
      showToast('Hausaufgabe konnte nicht gespeichert werden.', { tone: 'danger' });
    }
  });

  requestAnimationFrame(() => {
    backdrop.classList.add('is-visible');
    if (titleInput) titleInput.focus({ preventScroll: true });
  });
}

/* =========================================================================
   Hauptansicht: Hausaufgaben
   ========================================================================= */

export async function renderHausaufgabenView(container, context) {
  // Beim Rückkehren ins Hausaufgaben-Menü prüfen, ob 15 Min. Abwesenheit (oder 1 Std. gesamt) vergangen sind
  if (hwAwayCloseTimer !== null) {
    window.clearTimeout(hwAwayCloseTimer);
    hwAwayCloseTimer = null;
  }
  const nowEnter = Date.now();
  if (hwLeftViewAt !== null && nowEnter - hwLeftViewAt >= HW_AWAY_AUTO_COLLAPSE_MS) {
    expandedSubjectGroups.clear();
    expandedLernsituations.clear();
    hwLastActivityAt = null;
  } else if (hwLastActivityAt !== null && nowEnter - hwLastActivityAt >= HW_IN_VIEW_AUTO_COLLAPSE_MS) {
    expandedSubjectGroups.clear();
    expandedLernsituations.clear();
    hwLastActivityAt = null;
  }
  hwLeftViewAt = null;

  const rawList = await getActiveRecords(STORES.HAUSAUFGABEN);
  const allItems = rawList.map(normalizeHomework);
  const todayIso = getTodayIso();

  const subjects = [...new Set([...allItems.map((i) => i.subject).filter(Boolean), 'WSK'])].sort(
    (a, b) => (a === 'Betrieb' ? -1 : b === 'Betrieb' ? 1 : a.localeCompare(b, 'de'))
  );
  if (
    selectedSubjectFilter !== 'all' &&
    selectedSubjectFilter !== OVERDUE_FILTER_KEY &&
    selectedSubjectFilter !== COMPLETED_FILTER_KEY &&
    !subjects.includes(selectedSubjectFilter)
  ) {
    selectedSubjectFilter = 'all';
  }

  const totalOpen = allItems.filter((i) => !i.completed).length;
  const totalCompleted = allItems.length - totalOpen;
  const overdueCount = allItems.filter((i) => isHomeworkOverdue(i, todayIso)).length;

  const openCountBySubject = new Map();
  for (const item of allItems) {
    if (!item.completed && item.subject) {
      openCountBySubject.set(item.subject, (openCountBySubject.get(item.subject) || 0) + 1);
    }
  }

  const renderCard = (hw, { showSubjectPill = false } = {}) => {
    const deadline = getDeadlineInfo(hw.dueDate, hw.completed, todayIso);
    const doneSubCount = hw.subtasks.filter((s) => s.done).length;
    const totalSubCount = hw.subtasks.length;
    const isExpanded = expandedHomeworkIds.has(hw.id);
    const displayTitle = cleanHomeworkDisplayTitle(hw.title);

    const abgabeLinks = hw.links.filter((l) => l.kind === 'abgabe');
    const primaryAbgabeLink = abgabeLinks.find((l) => /abgabe/i.test(l.label) && !/^kurs:/i.test(l.label)) || abgabeLinks[0] || null;
    const aufgabeLinks = hw.links.filter((l) => l.kind === 'aufgabe');
    const modulLinks = hw.links.filter((l) => l.kind === 'modul' || l.kind === 'link');

    const hasDetails =
      Boolean(hw.description) ||
      totalSubCount > 0 ||
      hw.links.length > 0 ||
      hw.attachments.length > 0;

    const prioBadgeHtml =
      hw.priority === 'Dringend'
        ? '<span class="hw-pill hw-pill--danger">Dringend</span>'
        : hw.priority === 'Wichtig'
          ? '<span class="hw-pill hw-pill--warning">Wichtig</span>'
          : '';

    const renderLinkGroup = (label, list) => {
      if (!list || list.length === 0) return '';
      return `
        <div class="hw-detail-links-group">
          <span class="hw-detail-links-group__label">${escapeHtml(label)}</span>
          <div class="hw-link-list">
            ${list
              .map(
                (lnk) => `
                  <a
                    href="${escapeHtml(lnk.url)}"
                    target="_blank"
                    rel="noopener noreferrer"
                    class="hw-link-chip hw-link-chip--${escapeHtml(lnk.kind || 'link')} hw-link-chip--card"
                  >
                    <span class="hw-link-chip__dot" aria-hidden="true"></span>
                    <span>${escapeHtml(lnk.label)}</span>
                  </a>
                `
              )
              .join('')}
          </div>
        </div>
      `;
    };

    return `
      <article class="hw-card ${hw.completed ? 'is-completed' : ''} ${isExpanded ? 'is-expanded' : ''}" data-hw-id="${escapeHtml(hw.id)}">
        <div class="hw-card__summary">
          <label class="hw-card__check" title="${hw.completed ? 'Als offen markieren' : 'Als erledigt markieren'}">
            <input
              type="checkbox"
              data-hw-toggle="${escapeHtml(hw.id)}"
              ${hw.completed ? 'checked' : ''}
              aria-label="Hausaufgabe ${escapeHtml(displayTitle)} abhaken"
            >
          </label>

          <button
            type="button"
            class="hw-card__toggle-btn"
            data-hw-expand="${escapeHtml(hw.id)}"
            aria-expanded="${isExpanded ? 'true' : 'false'}"
          >
            <span class="hw-card__title">${escapeHtml(displayTitle)}</span>
            <span class="hw-card__meta-pills">
              ${showSubjectPill && hw.subject ? `<span class="hw-pill ${hw.subject === 'Betrieb' ? 'hw-pill--accent' : 'hw-pill--neutral'}">${escapeHtml(hw.subject)}</span>` : ''}
              <span class="hw-pill hw-type-pill hw-type-pill--${TASK_TYPE_CSS[hw.taskType] || 'abgabe'}">${escapeHtml(hw.taskType)}</span>
              ${prioBadgeHtml}
              ${deadline ? `<span class="hw-pill hw-pill--${deadline.tone}">${escapeHtml(deadline.label)}</span>` : ''}
              ${totalSubCount > 0 ? `<span class="hw-pill hw-pill--neutral">${doneSubCount}/${totalSubCount}</span>` : ''}
              ${!isExpanded && hw.links.length > 0 ? `<span class="hw-card__count-hint">${pluralizeDE(hw.links.length, 'Link', 'Links')}</span>` : ''}
            </span>
          </button>

          <div class="hw-card__actions">
            ${
              primaryAbgabeLink
                ? `
                  <a
                    href="${escapeHtml(primaryAbgabeLink.url)}"
                    target="_blank"
                    rel="noopener noreferrer"
                    class="hw-quick-abgabe-btn"
                    title="Direkt in Moodle öffnen"
                  >${hw.taskType === 'Abgabe' ? 'Abgabe' : hw.taskType === 'Übung' ? 'Übung' : 'Öffnen'} ↗</a>
                `
                : ''
            }
            <button
              type="button"
              class="btn btn--ghost btn--sm btn--icon-only"
              data-hw-edit="${escapeHtml(hw.id)}"
              aria-label="Hausaufgabe bearbeiten"
              title="Bearbeiten"
            >
              ${ICONS.edit}
            </button>
            <button
              type="button"
              class="btn btn--ghost btn--sm btn--icon-danger"
              data-hw-delete-row="${escapeHtml(hw.id)}"
              aria-label="Hausaufgabe löschen"
              title="In den Papierkorb verschieben"
            >
              ${ICONS.papierkorb}
            </button>
            ${
              hasDetails
                ? `
                  <button
                    type="button"
                    class="hw-card__chevron ${isExpanded ? 'is-open' : ''}"
                    data-hw-expand="${escapeHtml(hw.id)}"
                    aria-label="${isExpanded ? 'Details einklappen' : 'Details aufklappen'}"
                    title="${isExpanded ? 'Einklappen' : 'Aufklappen'}"
                  >▾</button>
                `
                : ''
            }
          </div>
        </div>

        ${
          isExpanded && hasDetails
            ? `
              <div class="hw-card__details">
                ${
                  totalSubCount > 0
                    ? `
                      <div class="hw-subtasks">
                        ${hw.subtasks
                          .map(
                            (st) => `
                              <label class="hw-subtask-item ${st.done ? 'is-done' : ''}">
                                <input
                                  type="checkbox"
                                  data-hw-subtask-toggle="${escapeHtml(hw.id)}"
                                  data-subtask-id="${escapeHtml(st.id)}"
                                  ${st.done ? 'checked' : ''}
                                >
                                <span>${escapeHtml(st.text)}</span>
                              </label>
                            `
                          )
                          .join('')}
                      </div>
                    `
                    : ''
                }

                ${renderLinkGroup('Aufgabenstellung', aufgabeLinks)}
                ${renderLinkGroup('Material & Fachmodule', modulLinks)}
                ${renderLinkGroup('Abgabe & Kurs', abgabeLinks)}

                ${hw.description ? `<p class="hw-card__desc">${escapeHtml(hw.description)}</p>` : ''}

                ${
                  hw.attachments.length > 0
                    ? `
                      <div class="hw-attachment-list">
                        ${hw.attachments
                          .map(
                            (att) => `
                              <button
                                type="button"
                                class="hw-attachment-chip hw-attachment-chip--clickable"
                                data-hw-att-open="${escapeHtml(hw.id)}"
                                data-att-id="${escapeHtml(att.id)}"
                              >
                                ${ICONS.fileGeneric}
                                <span>${escapeHtml(att.fileName)}</span>
                              </button>
                            `
                          )
                          .join('')}
                      </div>
                    `
                    : ''
                }
              </div>
            `
            : ''
        }
      </article>
    `;
  };

  const sortLernsituationKeys = (keys) =>
    [...keys].sort((a, b) => {
      const rank = (k) => {
        if (/^LS/i.test(k)) return 0;
        if (k === 'Tests & Klausuren') return 2;
        if (k === 'Allgemein') return 3;
        return 1;
      };
      const ra = rank(a);
      const rb = rank(b);
      if (ra !== rb) return ra - rb;
      return a.localeCompare(b, 'de', { numeric: true });
    });

  const renderByTypeInsideLs = (lsItems) => {
    const byType = new Map();
    for (const it of lsItems) {
      const t = it.taskType || 'Abgabe';
      if (!byType.has(t)) byType.set(t, []);
      byType.get(t).push(it);
    }
    const typeKeys = [...byType.keys()].sort(
      (a, b) => (TASK_TYPE_ORDER[a] ?? 9) - (TASK_TYPE_ORDER[b] ?? 9)
    );
    return typeKeys
      .map((typeKey) => {
        const typeItems = byType.get(typeKey) || [];
        const label = TASK_TYPE_PLURAL[typeKey] || typeKey;
        const cssMod = TASK_TYPE_CSS[typeKey] || 'abgabe';
        return `
          <div class="hw-type-group">
            <div class="hw-type-group__header">
              <span class="hw-type-group__dot hw-type-group__dot--${cssMod}" aria-hidden="true"></span>
              <span class="hw-type-group__label">${escapeHtml(label)}</span>
              <span class="hw-type-group__count">${typeItems.length}</span>
            </div>
            <div class="hw-list" role="list">
              ${typeItems.map((it) => renderCard(it, { showSubjectPill: false })).join('')}
            </div>
          </div>
        `;
      })
      .join('');
  };

  const renderLernsituationGroups = (subjectName, items, { isCompletedView = false } = {}) => {
    if (!items || items.length === 0) {
      return `<p class="hw-group-empty-hint">${isCompletedView ? 'Keine erledigten Aufgaben.' : 'Keine offenen Aufgaben.'}</p>`;
    }
    const byLs = new Map();
    for (const it of items) {
      const ls = it.lernsituation || 'Allgemein';
      if (!byLs.has(ls)) byLs.set(ls, []);
      byLs.get(ls).push(it);
    }
    const lsKeys = sortLernsituationKeys([...byLs.keys()]);
    return `
      <div class="hw-ls-groups">
        ${lsKeys
          .map((lsName) => {
            const lsItems = byLs.get(lsName) || [];
            const lsKey = `${isCompletedView ? 'done' : 'open'}::${subjectName}::${lsName}`;
            const isLsOpen = expandedLernsituations.has(lsKey);
            return `
              <section class="hw-ls-group ${isLsOpen ? 'is-open' : ''}" data-hw-ls="${escapeHtml(lsKey)}">
                <div
                  class="hw-ls-group__summary"
                  role="button"
                  tabindex="0"
                  aria-expanded="${isLsOpen ? 'true' : 'false'}"
                  data-hw-ls-toggle="${escapeHtml(lsKey)}"
                >
                  <div class="hw-ls-group__left">
                    <span class="hw-ls-group__chevron" aria-hidden="true">▾</span>
                    <span class="hw-ls-group__title">${escapeHtml(lsName)}</span>
                  </div>
                  <span class="hw-ls-group__count ${isCompletedView ? 'hw-ls-group__count--done' : ''}">${lsItems.length}</span>
                </div>
                <div class="hw-ls-group__collapse">
                  <div class="hw-ls-group__collapse-inner">
                    <div class="hw-ls-group__body">
                      ${renderByTypeInsideLs(lsItems)}
                    </div>
                  </div>
                </div>
              </section>
            `;
          })
          .join('')}
      </div>
    `;
  };

  const renderListHtml = () => {
    if (allItems.length === 0) {
      return `
        <section class="empty-state">
          <span class="empty-state__icon">${ICONS.homework}</span>
          <h2 class="empty-state__title">Noch keine Hausaufgaben</h2>
          <p class="empty-state__desc">
            Halte Aufgaben aus Berufsschule oder Betrieb mit Fälligkeitsdatum, Priorität,
            Checklisten-Unterpunkten und Arbeitsblatt-Anhängen fest.
          </p>
        </section>
      `;
    }

    const isCompletedView = selectedSubjectFilter === COMPLETED_FILTER_KEY;
    const q = searchQuery.trim().toLowerCase();
    const filtered = allItems.filter((hw) => {
      if (isCompletedView) {
        if (!hw.completed) return false;
      } else if (selectedSubjectFilter === OVERDUE_FILTER_KEY) {
        if (!isHomeworkOverdue(hw, todayIso)) return false;
      } else {
        if (hw.completed) return false;
        if (selectedSubjectFilter !== 'all' && hw.subject !== selectedSubjectFilter) {
          return false;
        }
      }
      if (!q) return true;
      const subText = hw.subtasks.map((s) => s.text).join(' ');
      const linkText = hw.links.map((l) => `${l.label} ${l.url}`).join(' ');
      const attText = hw.attachments.map((a) => a.fileName).join(' ');
      const hay = `${hw.title} ${hw.subject} ${hw.lernsituation} ${hw.taskType} ${hw.description} ${hw.priority} ${subText} ${linkText} ${attText}`.toLowerCase();
      return hay.includes(q);
    });

    if (filtered.length === 0) {
      const isOverdueEmpty = selectedSubjectFilter === OVERDUE_FILTER_KEY && !q;
      const isDoneEmpty = isCompletedView && !q;
      const isSubjectEmpty =
        selectedSubjectFilter !== 'all' &&
        selectedSubjectFilter !== OVERDUE_FILTER_KEY &&
        !isCompletedView &&
        !q;
      return `
        <section class="empty-state">
          <span class="empty-state__icon">${ICONS.homework}</span>
          <h2 class="empty-state__title">
            ${
              isOverdueEmpty
                ? 'Keine überfälligen Hausaufgaben'
                : isDoneEmpty
                  ? 'Noch keine erledigten Aufgaben'
                  : isSubjectEmpty
                    ? `Keine offenen Aufgaben in ${escapeHtml(selectedSubjectFilter)}`
                    : 'Keine passenden Hausaufgaben'
            }
          </h2>
          <p class="empty-state__desc">
            ${
              isOverdueEmpty
                ? 'Alle offenen Deadlines liegen im Zeitplan.'
                : isDoneEmpty
                  ? 'Sobald du eine Aufgabe abhakst oder in Moodle abgibst, erscheint sie hier.'
                  : isSubjectEmpty
                    ? `Alle Aufgaben für ${escapeHtml(selectedSubjectFilter)} sind erledigt oder noch nicht angelegt.`
                    : 'Passe deine Suche oder den Filter an, um alle Aufgaben zu sehen.'
            }
          </p>
        </section>
      `;
    }

    const list = isCompletedView ? sortCompletedHomework(filtered) : sortOpenHomework(filtered);

    // 1. Ansicht „Alle“ oder „Erledigt“ ohne Suche: Fach -> Lernsituation (aufklappbar) -> Typ
    if ((selectedSubjectFilter === 'all' || isCompletedView) && !q) {
      const grouped = new Map();
      if (!isCompletedView) {
        for (const subj of subjects) {
          grouped.set(subj, []);
        }
      }
      for (const item of list) {
        const key = item.subject || 'Sonstiges';
        if (!grouped.has(key)) grouped.set(key, []);
        grouped.get(key).push(item);
      }
      const groupKeys = [...grouped.keys()].sort((a, b) =>
        a === 'Betrieb' ? -1 : b === 'Betrieb' ? 1 : a.localeCompare(b, 'de')
      );
      return `
        <div class="hw-subject-groups">
          ${groupKeys
            .map((subj) => {
              const items = grouped.get(subj) || [];
              const cnt = items.length;
              const hwLevel = cnt === 0 ? 0 : cnt >= 5 ? 5 : cnt >= 3 ? 3 : 1;
              const groupStateKey = isCompletedView ? `done::${subj}` : subj;
              const isOpen = expandedSubjectGroups.has(groupStateKey);
              const mainCourse = (MOODLE_COURSE_SHORTCUTS[subj] || [])[0] || null;
              return `
                <section class="hw-subject-group ${isOpen ? 'is-open' : ''}" data-hw-group="${escapeHtml(groupStateKey)}">
                  <div
                    class="hw-subject-group__summary"
                    role="button"
                    tabindex="0"
                    aria-expanded="${isOpen ? 'true' : 'false'}"
                    data-hw-group-toggle="${escapeHtml(groupStateKey)}"
                  >
                    <div class="hw-subject-group__left">
                      <span class="hw-subject-group__chevron" aria-hidden="true">▾</span>
                      <span class="hw-subject-group__title">${escapeHtml(subj)}</span>
                      ${
                        isCompletedView
                          ? `<span class="hw-count-badge hw-count-badge--done" title="${pluralizeDE(cnt, 'erledigte Aufgabe', 'erledigte Aufgaben')}">${cnt}</span>`
                          : `<span class="hw-count-badge" data-hw-level="${hwLevel}" title="${pluralizeDE(cnt, 'offene Aufgabe', 'offene Aufgaben')}">${cnt}</span>`
                      }
                    </div>
                    ${
                      mainCourse
                        ? `<a href="${escapeHtml(mainCourse.url)}" target="_blank" rel="noopener noreferrer" class="hw-subject-group__link" data-stop-summary>${escapeHtml(mainCourse.label)} ↗</a>`
                        : ''
                    }
                  </div>
                  <div class="hw-subject-group__collapse">
                    <div class="hw-subject-group__collapse-inner">
                      <div class="hw-subject-group__content">
                        ${renderLernsituationGroups(subj, items, { isCompletedView })}
                      </div>
                    </div>
                  </div>
                </section>
              `;
            })
            .join('')}
        </div>
      `;
    }

    // 2. Einzelnes Fach ausgewählt (ohne Suche): direkt aufklappbare Lernsituationen -> Typ
    if (selectedSubjectFilter !== OVERDUE_FILTER_KEY && !q) {
      return renderLernsituationGroups(selectedSubjectFilter, list, { isCompletedView: false });
    }

    // 3. Überfällig oder aktive Suche: kompakte Liste mit Fach- & Typ-Pills
    return `
      <div class="hw-list" role="list">
        ${list.map((it) => renderCard(it, { showSubjectPill: true })).join('')}
      </div>
    `;
  };

  container.innerHTML = `
    <section class="view-header">
      <div>
        <p class="view-header__eyebrow">Aufgaben &amp; Deadlines</p>
        <h1 class="view-header__title">Hausaufgaben</h1>
        <p class="view-header__subtitle">
          ${
            allItems.length > 0
              ? `${pluralizeDE(totalOpen, 'offene Aufgabe', 'offene Aufgaben')}`
              : 'Berufsschule & Betrieb – Aufgaben, Checklisten und Anhänge im Überblick.'
          }
        </p>
      </div>
      <div class="view-header__actions">
        <button type="button" class="btn btn--primary btn--sm" id="btn-new-homework">
          ${ICONS.plus}
          <span>Neue Hausaufgabe</span>
        </button>
      </div>
    </section>

    ${
      allItems.length > 0
        ? `
          <div class="search-bar-wrap">
            <span class="search-bar__icon">${ICONS.search}</span>
            <input
              type="search"
              id="input-hw-search"
              class="form-control search-bar__input"
              value="${escapeHtml(searchQuery)}"
              aria-label="Hausaufgaben durchsuchen"
            >
            <button
              type="button"
              class="btn btn--ghost btn--sm search-bar__clear"
              id="btn-clear-hw-search"
              ${searchQuery ? '' : 'hidden'}
            >
              Zurücksetzen
            </button>
          </div>
        `
        : ''
    }

    <div class="hw-subject-filters" role="group" aria-label="Nach Fach filtern">
      <button
        type="button"
        class="wochenplan-filter-btn ${selectedSubjectFilter === 'all' ? 'is-active' : ''}"
        data-hw-subject-filter="all"
      >
        Alle (${totalOpen})
      </button>
      <button
        type="button"
        class="wochenplan-filter-btn ${overdueCount > 0 ? 'wochenplan-filter-btn--overdue' : ''} ${selectedSubjectFilter === OVERDUE_FILTER_KEY ? 'is-active' : ''}"
        data-hw-subject-filter="${OVERDUE_FILTER_KEY}"
      >
        Überfällig (${overdueCount})
      </button>
      <button
        type="button"
        class="wochenplan-filter-btn wochenplan-filter-btn--done ${selectedSubjectFilter === COMPLETED_FILTER_KEY ? 'is-active' : ''}"
        data-hw-subject-filter="${COMPLETED_FILTER_KEY}"
      >
        Erledigt (${totalCompleted})
      </button>
      ${subjects
        .map(
          (subj) => {
            const cnt = openCountBySubject.get(subj) || 0;
            return `
              <button
                type="button"
                class="wochenplan-filter-btn ${selectedSubjectFilter === subj ? 'is-active' : ''}"
                data-hw-subject-filter="${escapeHtml(subj)}"
              >
                ${escapeHtml(subj)}${cnt > 0 ? ` (${cnt})` : ''}
              </button>
            `;
          }
        )
        .join('')}
    </div>

    ${(() => {
      const courseLinks =
        MOODLE_COURSE_SHORTCUTS[selectedSubjectFilter] ||
        (selectedSubjectFilter === OVERDUE_FILTER_KEY || selectedSubjectFilter === COMPLETED_FILTER_KEY
          ? MOODLE_COURSE_SHORTCUTS.all
          : null);
      const linksHtml =
        courseLinks && courseLinks.length > 0
          ? courseLinks
              .map(
                (lk) => `
                  <a
                    href="${escapeHtml(lk.url)}"
                    target="_blank"
                    rel="noopener noreferrer"
                    class="hw-link-chip hw-link-chip--${escapeHtml(lk.kind || 'modul')} hw-link-chip--card"
                  >
                    <span class="hw-link-chip__dot" aria-hidden="true"></span>
                    <span>${escapeHtml(lk.label)} ↗</span>
                  </a>
                `
              )
              .join('')
          : '';
      return `
        <div class="hw-course-links-bar" aria-label="Moodle &amp; Ansicht">
          <div class="hw-course-links-bar__links">
            ${linksHtml}
          </div>
          <button type="button" class="btn btn--secondary btn--sm hw-toggle-all-btn" id="btn-hw-toggle-all-groups" hidden>
            <span class="hw-toggle-all-icon" aria-hidden="true">▾</span>
            <span class="hw-toggle-all-label">Alle aufklappen</span>
          </button>
        </div>
      `;
    })()}

    <section id="hw-list-host" aria-label="Hausaufgaben-Liste">
      ${renderListHtml()}
    </section>
  `;

  const reload = () =>
    preserveScrollDuring(container, () => renderHausaufgabenView(container, context));
  const listHost = container.querySelector('#hw-list-host');
  const searchInput = container.querySelector('#input-hw-search');
  const clearSearchBtn = container.querySelector('#btn-clear-hw-search');
  const toggleAllGroupsBtn = container.querySelector('#btn-hw-toggle-all-groups');

  const syncToggleAllGroupsBtn = () => {
    if (!toggleAllGroupsBtn || !listHost) return;
    const subjectGroups = [...listHost.querySelectorAll('[data-hw-group]')];
    const lsGroups = [...listHost.querySelectorAll('[data-hw-ls]')];
    const allCollapsibles = [...subjectGroups, ...lsGroups];
    if (allCollapsibles.length === 0) {
      toggleAllGroupsBtn.hidden = true;
      return;
    }
    toggleAllGroupsBtn.hidden = false;
    const anyOpen = allCollapsibles.some((el) => el.classList.contains('is-open'));
    const labelEl = toggleAllGroupsBtn.querySelector('.hw-toggle-all-label');
    const iconEl = toggleAllGroupsBtn.querySelector('.hw-toggle-all-icon');
    if (labelEl) labelEl.textContent = anyOpen ? 'Alle zuklappen' : 'Alle aufklappen';
    if (iconEl) iconEl.textContent = anyOpen ? '▴' : '▾';
  };

  const setGroupOpenState = (groupEl, open) => {
    const subj = groupEl.dataset.hwGroup;
    groupEl.classList.toggle('is-open', open);
    const summaryEl = groupEl.querySelector('[data-hw-group-toggle]');
    if (summaryEl) {
      summaryEl.setAttribute('aria-expanded', open ? 'true' : 'false');
    }
    if (subj) {
      if (open) expandedSubjectGroups.add(subj);
      else expandedSubjectGroups.delete(subj);
    }
  };

  const setLsOpenState = (lsEl, open) => {
    const key = lsEl.dataset.hwLs;
    lsEl.classList.toggle('is-open', open);
    const summaryEl = lsEl.querySelector('[data-hw-ls-toggle]');
    if (summaryEl) {
      summaryEl.setAttribute('aria-expanded', open ? 'true' : 'false');
    }
    if (key) {
      if (open) expandedLernsituations.add(key);
      else expandedLernsituations.delete(key);
    }
  };

  // Alle offenen Lernfelder/Fächer & Lernsituationen live im DOM mit der smoothen CSS-Animation zuklappen
  const smoothCollapseAllGroups = () => {
    expandedSubjectGroups.clear();
    expandedLernsituations.clear();
    hwLastActivityAt = null;
    hwLeftViewAt = null;
    clearHomeworkAutoCollapseTimers();
    if (!listHost || !listHost.isConnected) return;
    listHost.querySelectorAll('[data-hw-group].is-open').forEach((groupEl) => {
      groupEl.classList.remove('is-open');
      const summaryEl = groupEl.querySelector('[data-hw-group-toggle]');
      if (summaryEl) summaryEl.setAttribute('aria-expanded', 'false');
    });
    listHost.querySelectorAll('[data-hw-ls].is-open').forEach((lsEl) => {
      lsEl.classList.remove('is-open');
      const summaryEl = lsEl.querySelector('[data-hw-ls-toggle]');
      if (summaryEl) summaryEl.setAttribute('aria-expanded', 'false');
    });
    syncToggleAllGroupsBtn();
  };

  hwActiveCollapseAllFn = smoothCollapseAllGroups;

  // Falls bereits Gruppen offen sind, 1-Stunden-Timer im Menü weiterführen
  if (hasAnyExpandedGroups() && document.visibilityState === 'visible') {
    const elapsedInView = hwLastActivityAt ? Date.now() - hwLastActivityAt : 0;
    const remainingInView = Math.max(50, HW_IN_VIEW_AUTO_COLLAPSE_MS - elapsedInView);
    scheduleHomeworkInViewAutoClose(remainingInView);
  }

  // Tab-Wechsel / Minimieren ebenfalls als Abwesenheit vom Menü werten (15 Min.)
  if (hwVisibilityHandler) {
    document.removeEventListener('visibilitychange', hwVisibilityHandler);
    hwVisibilityHandler = null;
  }
  hwVisibilityHandler = () => {
    if (!listHost || !listHost.isConnected) return;
    if (document.visibilityState === 'hidden') {
      scheduleHomeworkAwayAutoClose();
    } else if (document.visibilityState === 'visible') {
      if (hwAwayCloseTimer !== null) {
        window.clearTimeout(hwAwayCloseTimer);
        hwAwayCloseTimer = null;
      }
      const nowVis = Date.now();
      const awayExceeded = hwLeftViewAt !== null && nowVis - hwLeftViewAt >= HW_AWAY_AUTO_COLLAPSE_MS;
      const inViewExceeded = hwLastActivityAt !== null && nowVis - hwLastActivityAt >= HW_IN_VIEW_AUTO_COLLAPSE_MS;
      hwLeftViewAt = null;
      if ((awayExceeded || inViewExceeded) && hasAnyExpandedGroups()) {
        // Smoothe Schließ-Animation direkt sichtbar beim Zurückkehren ausführen
        requestAnimationFrame(() => smoothCollapseAllGroups());
      } else if (hasAnyExpandedGroups()) {
        const remaining = hwLastActivityAt
          ? Math.max(50, HW_IN_VIEW_AUTO_COLLAPSE_MS - (nowVis - hwLastActivityAt))
          : HW_IN_VIEW_AUTO_COLLAPSE_MS;
        scheduleHomeworkInViewAutoClose(remaining);
      }
    }
  };
  document.addEventListener('visibilitychange', hwVisibilityHandler);

  if (context && typeof context.registerCleanup === 'function') {
    context.registerCleanup(() => {
      if (hwVisibilityHandler) {
        document.removeEventListener('visibilitychange', hwVisibilityHandler);
        hwVisibilityHandler = null;
      }
      if (hwActiveCollapseAllFn === smoothCollapseAllGroups) {
        hwActiveCollapseAllFn = null;
      }
      // Menü wurde verlassen → 15-Minuten-Timer starten
      scheduleHomeworkAwayAutoClose();
    });
  }

  const bindListEvents = () => {
    if (!listHost) return;

    listHost.querySelectorAll('[data-hw-group-toggle]').forEach((summaryEl) => {
      const toggleThisGroup = () => {
        const groupEl = summaryEl.closest('[data-hw-group]');
        if (!groupEl) return;
        const willOpen = !groupEl.classList.contains('is-open');
        setGroupOpenState(groupEl, willOpen);
        syncToggleAllGroupsBtn();
        noteHomeworkGroupActivity();
      };

      summaryEl.addEventListener('click', (ev) => {
        if (ev.target.closest('[data-stop-summary]')) return;
        toggleThisGroup();
      });

      summaryEl.addEventListener('keydown', (ev) => {
        if (ev.key === 'Enter' || ev.key === ' ') {
          ev.preventDefault();
          toggleThisGroup();
        }
      });
    });

    listHost.querySelectorAll('[data-hw-ls-toggle]').forEach((summaryEl) => {
      const toggleThisLs = () => {
        const lsEl = summaryEl.closest('[data-hw-ls]');
        if (!lsEl) return;
        const willOpen = !lsEl.classList.contains('is-open');
        setLsOpenState(lsEl, willOpen);
        syncToggleAllGroupsBtn();
        noteHomeworkGroupActivity();
      };

      summaryEl.addEventListener('click', () => {
        toggleThisLs();
      });

      summaryEl.addEventListener('keydown', (ev) => {
        if (ev.key === 'Enter' || ev.key === ' ') {
          ev.preventDefault();
          toggleThisLs();
        }
      });
    });

    syncToggleAllGroupsBtn();

    listHost.querySelectorAll('[data-stop-summary]').forEach((link) => {
      link.addEventListener('click', (ev) => {
        ev.stopPropagation();
      });
    });

    listHost.querySelectorAll('[data-hw-expand]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const id = btn.dataset.hwExpand;
        if (!id) return;
        if (expandedHomeworkIds.has(id)) {
          expandedHomeworkIds.delete(id);
        } else {
          expandedHomeworkIds.add(id);
        }
        noteHomeworkGroupActivity();
        listHost.innerHTML = renderListHtml();
        bindListEvents();
      });
    });

    listHost.querySelectorAll('[data-hw-toggle]').forEach((cb) => {
      cb.addEventListener('change', async () => {
        const id = cb.dataset.hwToggle;
        const target = allItems.find((i) => i.id === id);
        if (!target) return;
        const nextCompleted = cb.checked;
        const saved = await saveRecord(STORES.HAUSAUFGABEN, {
          ...target,
          completed: nextCompleted,
          completedAt: nextCompleted ? new Date().toISOString() : null
        });
        if (saved.googleCalendarEventId && getDriveState().connected && navigator.onLine) {
          syncHomeworkToGoogleCalendar(saved).catch(() => {});
        }
        showToast(nextCompleted ? 'Hausaufgabe erledigt.' : 'Hausaufgabe wieder geöffnet.', {
          tone: nextCompleted ? 'success' : 'info',
          duration: 1800
        });
        await reload();
      });
    });

    listHost.querySelectorAll('[data-hw-subtask-toggle]').forEach((cb) => {
      cb.addEventListener('change', async () => {
        const hwId = cb.dataset.hwSubtaskToggle;
        const stId = cb.dataset.subtaskId;
        const target = allItems.find((i) => i.id === hwId);
        if (!target) return;
        const nextSubtasks = target.subtasks.map((s) =>
          s.id === stId ? { ...s, done: cb.checked } : s
        );
        await saveRecord(STORES.HAUSAUFGABEN, {
          ...target,
          subtasks: nextSubtasks
        });
        await reload();
      });
    });

    listHost.querySelectorAll('[data-hw-att-open]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const hw = allItems.find((i) => i.id === btn.dataset.hwAttOpen);
        const att = hw?.attachments.find((a) => a.id === btn.dataset.attId);
        if (att) openAttachmentPreview(att);
      });
    });

    listHost.querySelectorAll('[data-hw-edit]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const target = allItems.find((i) => i.id === btn.dataset.hwEdit);
        if (target) {
          openHomeworkModal({ item: target, onSaved: reload, onDeleted: reload });
        }
      });
    });

    listHost.querySelectorAll('[data-hw-delete-row]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const target = allItems.find((i) => i.id === btn.dataset.hwDeleteRow);
        if (!target) return;
        const confirmed = await showConfirmDialog({
          title: `Hausaufgabe „${target.title}“ löschen?`,
          message:
            'Der Eintrag wird in den Papierkorb verschoben und kann dort innerhalb von 14 Tagen wiederhergestellt werden.',
          confirmText: 'In den Papierkorb',
          cancelText: 'Abbrechen',
          destructive: true
        });
        if (!confirmed) return;
        await softDeleteRecord(STORES.HAUSAUFGABEN, target.id);
        if (target.googleCalendarEventId) {
          deleteGoogleCalendarEvent(target.googleCalendarEventId, target.googleCalendarId).catch(() => {});
        }
        showToast('Hausaufgabe in den Papierkorb verschoben.', { tone: 'info' });
        await reload();
      });
    });
  };

  bindListEvents();

  const newBtn = container.querySelector('#btn-new-homework');
  if (newBtn) {
    newBtn.addEventListener('click', () => {
      const defaultSubject =
        selectedSubjectFilter !== 'all' && selectedSubjectFilter !== OVERDUE_FILTER_KEY
          ? selectedSubjectFilter
          : '';
      openHomeworkModal({ item: null, defaultSubject, onSaved: reload, onDeleted: reload });
    });
  }

  if (toggleAllGroupsBtn && listHost) {
    toggleAllGroupsBtn.addEventListener('click', () => {
      const subjectGroups = [...listHost.querySelectorAll('[data-hw-group]')];
      const lsGroups = [...listHost.querySelectorAll('[data-hw-ls]')];
      const allCollapsibles = [...subjectGroups, ...lsGroups];
      if (allCollapsibles.length === 0) return;
      const anyOpen = allCollapsibles.some((el) => el.classList.contains('is-open'));
      subjectGroups.forEach((groupEl) => setGroupOpenState(groupEl, !anyOpen));
      lsGroups.forEach((lsEl) => setLsOpenState(lsEl, !anyOpen));
      syncToggleAllGroupsBtn();
      noteHomeworkGroupActivity();
    });
  }

  if (searchInput && listHost) {
    searchInput.addEventListener('input', () => {
      searchQuery = searchInput.value;
      if (clearSearchBtn) clearSearchBtn.hidden = !searchQuery;
      listHost.innerHTML = renderListHtml();
      bindListEvents();
    });
  }

  if (clearSearchBtn && searchInput && listHost) {
    clearSearchBtn.addEventListener('click', () => {
      searchQuery = '';
      searchInput.value = '';
      clearSearchBtn.hidden = true;
      listHost.innerHTML = renderListHtml();
      bindListEvents();
      searchInput.focus();
    });
  }

  container.querySelectorAll('[data-hw-subject-filter]').forEach((btn) => {
    btn.addEventListener('click', () => {
      selectedSubjectFilter = btn.dataset.hwSubjectFilter || 'all';
      reload();
    });
  });
}
