/**
 * Gedanken-Bereich:
 * - Freies Textfeld für spontane Gedanken & Notizen (Auto-Save in IndexedDB + Google-Drive-Sync)
 * - Integrierte Checkliste zum Abhaken & Durchstreichen
 */

import { getSetting, setSetting } from '../db.js';
import { pluralizeDE } from '../date-utils.js';
import { copyTextToClipboard } from '../pdf-export.js';
import { ICONS, escapeHtml, showToast } from '../ui.js';

export const GEDANKEN_SETTING_KEY = 'gedankenState';

function normalizeGedankenState(raw) {
  const obj = raw && typeof raw === 'object' ? raw : {};
  const list = Array.isArray(obj.checklist)
    ? obj.checklist
        .filter((it) => it && typeof it.text === 'string' && it.text.trim())
        .map((it) => ({
          id:
            typeof it.id === 'string' && it.id
              ? it.id
              : `gd_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
          text: String(it.text).trim(),
          done: Boolean(it.done),
          createdAt: typeof it.createdAt === 'string' ? it.createdAt : new Date().toISOString()
        }))
    : [];

  return {
    text: typeof obj.text === 'string' ? obj.text : '',
    checklist: list,
    updatedAt: typeof obj.updatedAt === 'string' ? obj.updatedAt : null
  };
}

export async function loadGedankenState() {
  const raw = await getSetting(GEDANKEN_SETTING_KEY, null);
  return normalizeGedankenState(raw);
}

async function saveGedankenState(nextState) {
  const normalized = {
    ...normalizeGedankenState(nextState),
    updatedAt: new Date().toISOString()
  };
  await setSetting(GEDANKEN_SETTING_KEY, normalized);
  return normalized;
}

export async function renderGedankenView(container, context = {}) {
  let state = await loadGedankenState();
  let saveTimer = null;
  let dirtyText = false;

  const renderChecklistHtml = () => {
    const items = state.checklist;
    if (items.length === 0) {
      return '<p class="gedanken-empty">Noch keine Punkte auf der Checkliste.</p>';
    }

    const sorted = [...items].sort((a, b) => Number(a.done) - Number(b.done));
    return `
      <ul class="gedanken-checklist" role="list">
        ${sorted
          .map(
            (item) => `
              <li class="gedanken-check-item ${item.done ? 'is-done' : ''}" data-gd-item="${escapeHtml(item.id)}">
                <label class="gedanken-check-item__label">
                  <input
                    type="checkbox"
                    class="hw-checkbox gedanken-check-item__box"
                    data-gd-toggle="${escapeHtml(item.id)}"
                    ${item.done ? 'checked' : ''}
                  >
                  <span class="gedanken-check-item__text">${escapeHtml(item.text)}</span>
                </label>
                <button
                  type="button"
                  class="gedanken-check-item__del"
                  data-gd-delete="${escapeHtml(item.id)}"
                  aria-label="Eintrag löschen"
                  title="Löschen"
                >×</button>
              </li>
            `
          )
          .join('')}
      </ul>
    `;
  };

  const countOpen = () => state.checklist.filter((it) => !it.done).length;
  const countDone = () => state.checklist.filter((it) => it.done).length;

  container.innerHTML = `
    <section class="view-header">
      <div>
        <p class="view-header__eyebrow">Notizen &amp; Aufgaben</p>
        <h1 class="view-header__title">Gedanken</h1>
        <p class="view-header__subtitle">Freie Notizen und schnelle Checklisten.</p>
      </div>
    </section>

    <div class="gedanken-grid">
      <section class="card gedanken-card" aria-labelledby="gedanken-notes-title">
        <div class="gedanken-card__head">
          <h2 id="gedanken-notes-title" class="card__title">Freitext</h2>
          <div class="gedanken-card__head-right">
            <span class="save-indicator" id="gedanken-save-status">Gespeichert</span>
            <button type="button" class="btn btn--ghost btn--sm" id="btn-gedanken-copy">
              ${ICONS.copy}
              <span>Kopieren</span>
            </button>
          </div>
        </div>
        <textarea
          id="gedanken-free-text"
          class="form-control gedanken-textarea"
          rows="14"
          aria-label="Freie Gedanken"
        >${escapeHtml(state.text)}</textarea>
      </section>

      <section class="card gedanken-card" aria-labelledby="gedanken-checklist-title">
        <div class="gedanken-card__head">
          <div class="gedanken-card__title-wrap">
            <h2 id="gedanken-checklist-title" class="card__title">Checkliste</h2>
            <span class="gedanken-count-pill" id="gedanken-open-count">${pluralizeDE(countOpen(), 'offen', 'offen')}</span>
          </div>
          <button
            type="button"
            class="btn btn--ghost btn--sm"
            id="btn-gedanken-clear-done"
            ${countDone() > 0 ? '' : 'hidden'}
          >
            Erledigte entfernen
          </button>
        </div>

        <form class="gedanken-add-form" id="form-gedanken-add">
          <input
            type="text"
            id="input-gedanken-item"
            class="form-control form-control--sm"
            autocomplete="off"
            aria-label="Neuer Checklisten-Punkt"
          >
          <button type="submit" class="btn btn--primary btn--sm">
            ${ICONS.plus}
            <span>Hinzufügen</span>
          </button>
        </form>

        <div id="gedanken-checklist-host">
          ${renderChecklistHtml()}
        </div>
      </section>
    </div>
  `;

  const textarea = container.querySelector('#gedanken-free-text');
  const saveStatusEl = container.querySelector('#gedanken-save-status');
  const copyBtn = container.querySelector('#btn-gedanken-copy');
  const addForm = container.querySelector('#form-gedanken-add');
  const newItemInput = container.querySelector('#input-gedanken-item');
  const listHost = container.querySelector('#gedanken-checklist-host');
  const openCountEl = container.querySelector('#gedanken-open-count');
  const clearDoneBtn = container.querySelector('#btn-gedanken-clear-done');

  const flushTextSave = async () => {
    if (saveTimer) {
      window.clearTimeout(saveTimer);
      saveTimer = null;
    }
    if (!dirtyText || !textarea) return;
    dirtyText = false;
    state.text = textarea.value;
    state = await saveGedankenState(state);
    if (saveStatusEl) saveStatusEl.textContent = 'Gespeichert';
  };

  if (context.registerCleanup) {
    context.registerCleanup(() => flushTextSave());
  }

  if (textarea) {
    textarea.addEventListener('input', () => {
      dirtyText = true;
      if (saveStatusEl) saveStatusEl.textContent = 'Speichert…';
      if (saveTimer) window.clearTimeout(saveTimer);
      saveTimer = window.setTimeout(() => {
        flushTextSave().catch((err) => console.error('[Gedanken] Speichern fehlgeschlagen:', err));
      }, 380);
    });
    textarea.addEventListener('blur', () => {
      flushTextSave().catch(() => {});
    });
  }

  if (copyBtn && textarea) {
    copyBtn.addEventListener('click', async () => {
      const content = textarea.value.trim();
      if (!content) {
        showToast('Noch kein Text zum Kopieren vorhanden.', { tone: 'info' });
        return;
      }
      const ok = await copyTextToClipboard(content);
      showToast(ok ? 'Text kopiert.' : 'Kopieren nicht möglich.', { tone: ok ? 'success' : 'warning' });
    });
  }

  const refreshChecklistUI = () => {
    if (listHost) {
      listHost.innerHTML = renderChecklistHtml();
      bindChecklistEvents();
    }
    if (openCountEl) {
      openCountEl.textContent = `${countOpen()} offen`;
    }
    if (clearDoneBtn) {
      clearDoneBtn.hidden = countDone() === 0;
    }
  };

  const bindChecklistEvents = () => {
    if (!listHost) return;

    listHost.querySelectorAll('[data-gd-toggle]').forEach((cb) => {
      cb.addEventListener('change', async () => {
        const id = cb.dataset.gdToggle;
        state.checklist = state.checklist.map((item) =>
          item.id === id ? { ...item, done: cb.checked } : item
        );
        state = await saveGedankenState(state);
        refreshChecklistUI();
      });
    });

    listHost.querySelectorAll('[data-gd-delete]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const id = btn.dataset.gdDelete;
        state.checklist = state.checklist.filter((item) => item.id !== id);
        state = await saveGedankenState(state);
        refreshChecklistUI();
      });
    });
  };
  bindChecklistEvents();

  if (addForm && newItemInput) {
    addForm.addEventListener('submit', async (ev) => {
      ev.preventDefault();
      const text = newItemInput.value.trim();
      if (!text) return;
      state.checklist.unshift({
        id: `gd_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
        text,
        done: false,
        createdAt: new Date().toISOString()
      });
      newItemInput.value = '';
      state = await saveGedankenState(state);
      refreshChecklistUI();
      newItemInput.focus({ preventScroll: true });
    });
  }

  if (clearDoneBtn) {
    clearDoneBtn.addEventListener('click', async () => {
      state.checklist = state.checklist.filter((item) => !item.done);
      state = await saveGedankenState(state);
      refreshChecklistUI();
      showToast('Erledigte Punkte entfernt.', { tone: 'info' });
    });
  }
}
