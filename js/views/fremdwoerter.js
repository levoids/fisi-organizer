/**
 * Fremdwörter (Betrieb) (Phase 3 · Teil B):
 * 1. Aufbau pro Eintrag: genau 3 Felder – „Begriff“, „Erklärung“, optionales „Fotofeld“
 *    (Bild-Upload / Kamera, clientseitig moderat komprimiert in IndexedDB, per Klick groß anzeigbar)
 * 2. Übersicht: alphabetisch sortierte Liste mit schneller Live-Suche, Bearbeiten & Löschen (14-Tage-Papierkorb)
 * 3. Optionaler Abfrage-Modus (Karteikarten): wird NUR angezeigt, wenn der Schalter in den Einstellungen aktiv ist.
 */

import {
  STORES,
  getActiveRecords,
  getSetting,
  saveRecord,
  softDeleteRecord
} from '../db.js';
import { pluralizeDE } from '../date-utils.js';
import {
  compressImageBlob,
  formatFileSizeDE,
  openImageLightbox
} from '../media-utils.js';
import { ICONS, escapeHtml, showConfirmDialog, showToast } from '../ui.js';

let searchQuery = '';
let activeMode = 'list'; // 'list' | 'quiz'
let quizIndex = 0;
let quizRevealed = false;

/**
 * Sortiert Fremdwörter alphabetisch (deutsch, Groß-/Kleinschreibung ignoriert).
 */
function sortAlphabetically(entries) {
  return [...entries].sort((a, b) =>
    String(a.term || '').localeCompare(String(b.term || ''), 'de', { sensitivity: 'base' })
  );
}

/**
 * Öffnet das 3-Felder-Modal (Begriff, Erklärung, optionales Foto) zum Anlegen oder Bearbeiten.
 * @param {{ entry?: object | null, onSaved: () => Promise<void> }} config
 */
function openTermFormModal({ entry = null, onSaved }) {
  const root = document.getElementById('modal-root');
  if (!root) return;

  const isEdit = Boolean(entry);
  const previouslyFocused = document.activeElement;

  let workingPhotoBlob = entry?.photoBlob instanceof Blob ? entry.photoBlob : null;
  let workingPhotoName = entry?.photoName || null;
  let workingPhotoType = entry?.photoType || (workingPhotoBlob ? workingPhotoBlob.type : null);
  let photoChanged = false;
  let previewObjectUrl = null;

  const backdrop = document.createElement('div');
  backdrop.className = 'modal-backdrop';
  backdrop.innerHTML = `
    <form class="modal-dialog modal-dialog--term" role="dialog" aria-modal="true" aria-labelledby="term-modal-title">
      <div class="preview-modal__header">
        <div>
          <h2 id="term-modal-title" class="modal-dialog__title">
            ${isEdit ? 'Begriff bearbeiten' : 'Neuen Begriff anlegen'}
          </h2>
          <p class="preview-modal__subtitle">Begriff, Erklärung und optional ein Foto (wird lokal komprimiert).</p>
        </div>
        <button type="button" class="btn btn--ghost btn--sm" data-term-close>Schließen</button>
      </div>

      <div class="term-modal__fields">
        <div class="form-field">
          <label class="form-label" for="term-input-begriff">Begriff</label>
          <input
            type="text"
            id="term-input-begriff"
            class="form-control"
            required
            autocomplete="off"
            placeholder="z. B. VLAN, DHCP, Redundanz"
            value="${escapeHtml(entry?.term || '')}"
          >
        </div>

        <div class="form-field">
          <label class="form-label" for="term-input-erklaerung">Erklärung</label>
          <textarea
            id="term-input-erklaerung"
            class="form-control term-modal__textarea"
            rows="5"
            required
            placeholder="Verständliche Erklärung aus dem Betrieb…"
          >${escapeHtml(entry?.definition || '')}</textarea>
        </div>

        <div class="form-field">
          <label class="form-label" for="term-input-photo">Foto (optional)</label>
          <div class="photo-upload-box" id="term-photo-box">
            <div class="photo-upload-box__controls">
              <button type="button" class="btn btn--secondary btn--sm" id="btn-choose-photo">
                ${ICONS.image}
                <span>Foto auswählen</span>
              </button>
              <button type="button" class="btn btn--ghost btn--sm" id="btn-remove-photo" hidden>
                Foto entfernen
              </button>
              <input
                type="file"
                id="term-input-photo"
                class="sr-only-input"
                accept="image/*"
                aria-label="Optionales Foto auswählen"
              >
            </div>
            <p class="photo-upload-box__hint" id="term-photo-status">
              Kein Foto ausgewählt
            </p>
            <div class="photo-upload-box__preview" id="term-photo-preview" hidden></div>
          </div>
        </div>
      </div>

      <div class="modal-dialog__actions">
        <button type="button" class="btn btn--secondary" data-term-close>Abbrechen</button>
        <button type="submit" class="btn btn--primary" id="btn-save-term">
          ${isEdit ? 'Änderungen speichern' : 'Speichern'}
        </button>
      </div>
    </form>
  `;

  root.innerHTML = '';
  root.appendChild(backdrop);

  const form = backdrop.querySelector('form');
  const begriffInput = backdrop.querySelector('#term-input-begriff');
  const erklaerungInput = backdrop.querySelector('#term-input-erklaerung');
  const photoInput = backdrop.querySelector('#term-input-photo');
  const choosePhotoBtn = backdrop.querySelector('#btn-choose-photo');
  const removePhotoBtn = backdrop.querySelector('#btn-remove-photo');
  const photoStatusEl = backdrop.querySelector('#term-photo-status');
  const photoPreviewEl = backdrop.querySelector('#term-photo-preview');
  const saveBtn = backdrop.querySelector('#btn-save-term');

  const refreshPhotoPreview = () => {
    if (previewObjectUrl) {
      URL.revokeObjectURL(previewObjectUrl);
      previewObjectUrl = null;
    }

    if (workingPhotoBlob instanceof Blob) {
      previewObjectUrl = URL.createObjectURL(workingPhotoBlob);
      photoPreviewEl.hidden = false;
      photoPreviewEl.innerHTML = `
        <img src="${previewObjectUrl}" alt="Vorschau" class="photo-upload-box__img">
      `;
      removePhotoBtn.hidden = false;
      photoStatusEl.textContent = `${workingPhotoName || 'Foto'} · ${formatFileSizeDE(workingPhotoBlob.size)} (komprimiert)`;
    } else {
      photoPreviewEl.hidden = true;
      photoPreviewEl.innerHTML = '';
      removePhotoBtn.hidden = true;
      photoStatusEl.textContent = 'Kein Foto ausgewählt (optional)';
    }
  };

  refreshPhotoPreview();

  requestAnimationFrame(() => {
    backdrop.classList.add('is-visible');
    if (begriffInput) begriffInput.focus();
  });

  const close = () => {
    document.removeEventListener('keydown', onKeyDown);
    backdrop.classList.remove('is-visible');
    window.setTimeout(() => {
      if (previewObjectUrl) {
        URL.revokeObjectURL(previewObjectUrl);
        previewObjectUrl = null;
      }
      if (backdrop.parentNode === root) {
        root.innerHTML = '';
      }
      if (previouslyFocused && typeof previouslyFocused.focus === 'function') {
        previouslyFocused.focus();
      }
    }, 160);
  };

  const onKeyDown = (event) => {
    if (event.key === 'Escape') {
      event.preventDefault();
      close();
    }
  };

  document.addEventListener('keydown', onKeyDown);

  backdrop.addEventListener('click', (event) => {
    if (event.target === backdrop || event.target.closest('[data-term-close]')) {
      close();
    }
  });

  if (choosePhotoBtn && photoInput) {
    choosePhotoBtn.addEventListener('click', () => {
      photoInput.value = '';
      photoInput.click();
    });
  }

  if (removePhotoBtn) {
    removePhotoBtn.addEventListener('click', () => {
      workingPhotoBlob = null;
      workingPhotoName = null;
      workingPhotoType = null;
      photoChanged = true;
      refreshPhotoPreview();
    });
  }

  if (photoInput) {
    photoInput.addEventListener('change', async () => {
      const file = photoInput.files && photoInput.files[0];
      if (!file) return;

      if (!file.type.startsWith('image/')) {
        showToast('Bitte eine Bilddatei auswählen.', { tone: 'warning' });
        return;
      }

      photoStatusEl.textContent = 'Komprimiere Foto…';
      if (saveBtn) saveBtn.disabled = true;

      try {
        const { blob, type } = await compressImageBlob(file, {
          maxDimension: 1400,
          quality: 0.78
        });
        workingPhotoBlob = blob;
        workingPhotoName = file.name;
        workingPhotoType = type;
        photoChanged = true;
        refreshPhotoPreview();
      } catch (err) {
        console.error('[Fremdwörter] Bildkomprimierung fehlgeschlagen:', err);
        showToast('Foto konnte nicht verarbeitet werden.', { tone: 'danger' });
        refreshPhotoPreview();
      } finally {
        if (saveBtn) saveBtn.disabled = false;
      }
    });
  }

  if (form) {
    form.addEventListener('submit', async (event) => {
      event.preventDefault();
      const term = begriffInput.value.trim();
      const definition = erklaerungInput.value.trim();
      if (!term || !definition) return;

      try {
        await saveRecord(STORES.FREMDWOERTER, {
          ...(entry || {}),
          term,
          definition,
          photoBlob: workingPhotoBlob,
          photoName: workingPhotoName,
          photoType: workingPhotoType,
          ...(photoChanged ? { drivePhotoFileId: null, drivePhotoFileName: null } : {})
        });
        close();
        showToast(
          isEdit ? `„${term}“ aktualisiert.` : `„${term}“ gespeichert.`,
          { tone: 'success' }
        );
        await onSaved();
      } catch (err) {
        console.error('[Glossar] Speichern fehlgeschlagen:', err);
        showToast('Begriff konnte nicht gespeichert werden.', { tone: 'danger' });
      }
    });
  }
}

/**
 * Rendert den Bereich „Fremdwörter (Betrieb)“.
 * @param {HTMLElement} container
 * @param {{ registerCleanup?: (fn: () => void) => void }} context
 */
export async function renderFremdwoerterView(container, context) {
  const [rawEntries, quizModeEnabled] = await Promise.all([
    getActiveRecords(STORES.FREMDWOERTER),
    getSetting('quizModeEnabled', false)
  ]);

  const entries = sortAlphabetically(rawEntries);

  // Abfrage-Modus NUR verfügbar, wenn Schalter in Einstellungen aktiv ist
  if (!quizModeEnabled) {
    activeMode = 'list';
  }

  if (quizIndex >= entries.length) {
    quizIndex = Math.max(0, entries.length - 1);
  }

  const activeObjectUrls = [];
  let quizKeyHandler = null;

  const cleanupResources = () => {
    while (activeObjectUrls.length > 0) {
      URL.revokeObjectURL(activeObjectUrls.pop());
    }
    if (quizKeyHandler) {
      document.removeEventListener('keydown', quizKeyHandler);
      quizKeyHandler = null;
    }
  };

  if (context.registerCleanup) {
    context.registerCleanup(cleanupResources);
  }

  const createTrackedUrl = (blob) => {
    const url = URL.createObjectURL(blob);
    activeObjectUrls.push(url);
    return url;
  };

  const reloadView = () => {
    cleanupResources();
    return renderFremdwoerterView(container, context);
  };

  const modeSwitchHtml = quizModeEnabled
    ? `
      <div class="mode-tabs" role="tablist" aria-label="Ansichtsmodus">
        <button
          type="button"
          class="mode-tabs__btn ${activeMode === 'list' ? 'is-active' : ''}"
          role="tab"
          aria-selected="${activeMode === 'list' ? 'true' : 'false'}"
          data-set-mode="list"
        >
          Übersicht
        </button>
        <button
          type="button"
          class="mode-tabs__btn ${activeMode === 'quiz' ? 'is-active' : ''}"
          role="tab"
          aria-selected="${activeMode === 'quiz' ? 'true' : 'false'}"
          data-set-mode="quiz"
        >
          ${ICONS.cards}
          <span>Abfrage-Modus</span>
        </button>
      </div>
    `
    : '';

  const renderListBody = (query) => {
    const q = query.trim().toLowerCase();
    const filtered = q
      ? entries.filter(
          (entry) =>
            String(entry.term || '').toLowerCase().includes(q) ||
            String(entry.definition || '').toLowerCase().includes(q)
        )
      : entries;

    if (entries.length === 0) {
      return `
        <section class="empty-state">
          <span class="empty-state__icon">${ICONS.fremdwoerter}</span>
          <h2 class="empty-state__title">Noch keine Begriffe im Glossar</h2>
          <p class="empty-state__desc">
            Sammle Fachbegriffe aus dem Betrieb mit kurzer Erklärung und optionalem Foto –
            alphabetisch sortiert und sofort durchsuchbar.
          </p>
          <div class="empty-state__actions">
            <button type="button" class="btn btn--primary" data-action-new-term>
              ${ICONS.plus}
              <span>Ersten Begriff anlegen</span>
            </button>
          </div>
        </section>
      `;
    }

    if (filtered.length === 0) {
      return `
        <section class="empty-state">
          <span class="empty-state__icon">${ICONS.search}</span>
          <h2 class="empty-state__title">Kein Treffer für „${escapeHtml(query.trim())}“</h2>
          <p class="empty-state__desc">
            Kein gespeicherter Begriff und keine Erklärung passt zu deiner Suche.
          </p>
        </section>
      `;
    }

    return `
      <div class="glossary-list" role="list">
        ${filtered
          .map((entry) => {
            const hasPhoto = entry.photoBlob instanceof Blob;
            const thumbUrl = hasPhoto ? createTrackedUrl(entry.photoBlob) : null;
            return `
              <article class="card glossary-card" role="listitem" data-term-id="${escapeHtml(entry.id)}">
                <div class="glossary-card__content">
                  <div class="glossary-card__text">
                    <h2 class="glossary-card__term">${escapeHtml(entry.term)}</h2>
                    <p class="glossary-card__def">${escapeHtml(entry.definition)}</p>
                  </div>
                  ${
                    thumbUrl
                      ? `
                        <button
                          type="button"
                          class="glossary-card__thumb-btn"
                          data-open-photo="${escapeHtml(entry.id)}"
                          aria-label="Foto zu ${escapeHtml(entry.term)} groß anzeigen"
                          title="Klicken zum Vergrößern"
                        >
                          <img src="${thumbUrl}" alt="${escapeHtml(entry.term)}" class="glossary-card__thumb">
                        </button>
                      `
                      : ''
                  }
                </div>
                <div class="glossary-card__actions">
                  <button type="button" class="btn btn--secondary btn--sm" data-edit-term="${escapeHtml(entry.id)}">
                    ${ICONS.edit}
                    <span>Bearbeiten</span>
                  </button>
                  <button
                    type="button"
                    class="btn btn--ghost btn--sm btn--icon-danger"
                    data-delete-term="${escapeHtml(entry.id)}"
                    aria-label="${escapeHtml(entry.term)} löschen"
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
  };

  const renderQuizBody = () => {
    if (entries.length === 0) {
      return `
        <section class="empty-state">
          <span class="empty-state__icon">${ICONS.cards}</span>
          <h2 class="empty-state__title">Keine Karteikarten vorhanden</h2>
          <p class="empty-state__desc">
            Lege zuerst mindestens einen Begriff an, um den Abfrage-Modus zu nutzen.
          </p>
          <div class="empty-state__actions">
            <button type="button" class="btn btn--primary" data-action-new-term>
              ${ICONS.plus}
              <span>Begriff anlegen</span>
            </button>
          </div>
        </section>
      `;
    }

    const current = entries[quizIndex] || entries[0];
    const hasPhoto = current.photoBlob instanceof Blob;
    const photoUrl = hasPhoto && quizRevealed ? createTrackedUrl(current.photoBlob) : null;

    return `
      <section class="quiz-stage" aria-label="Karteikarten-Abfrage">
        <div class="quiz-stage__meta">
          <span class="quiz-progress">Karte ${quizIndex + 1} von ${entries.length}</span>
          <span class="quiz-hint">Klicke auf die Karte, um die Erklärung ${quizRevealed ? 'auszublenden' : 'aufzudecken'}</span>
        </div>

        <div
          class="card flashcard ${quizRevealed ? 'is-revealed' : ''}"
          id="flashcard-surface"
          role="button"
          tabindex="0"
          aria-expanded="${quizRevealed ? 'true' : 'false'}"
        >
          <div class="flashcard__front">
            <span class="flashcard__label">Begriff</span>
            <h2 class="flashcard__term">${escapeHtml(current.term)}</h2>
          </div>

          ${
            quizRevealed
              ? `
                <div class="flashcard__back">
                  <span class="flashcard__label">Erklärung</span>
                  <p class="flashcard__def">${escapeHtml(current.definition)}</p>
                  ${
                    photoUrl
                      ? `
                        <div class="flashcard__photo-wrap">
                          <button
                            type="button"
                            class="flashcard__photo-btn"
                            data-open-photo="${escapeHtml(current.id)}"
                            title="Foto groß anzeigen"
                          >
                            <img src="${photoUrl}" alt="${escapeHtml(current.term)}" class="flashcard__photo">
                          </button>
                        </div>
                      `
                      : ''
                  }
                </div>
              `
              : `
                <div class="flashcard__prompt">
                  <span class="btn btn--primary btn--sm">Antwort aufdecken</span>
                </div>
              `
          }
        </div>

        <div class="quiz-controls">
          <button type="button" class="btn btn--secondary" id="btn-quiz-prev" ${entries.length <= 1 ? 'disabled' : ''}>
            ${ICONS.arrowLeft}
            <span>Zurück</span>
          </button>
          <button type="button" class="btn btn--secondary" id="btn-quiz-random" ${entries.length <= 1 ? 'disabled' : ''}>
            ${ICONS.shuffle}
            <span>Zufällig</span>
          </button>
          <button type="button" class="btn btn--primary" id="btn-quiz-next" ${entries.length <= 1 ? 'disabled' : ''}>
            <span>Weiter</span>
            ${ICONS.arrowRight}
          </button>
        </div>
      </section>
    `;
  };

  container.innerHTML = `
    <section class="view-header">
      <div>
        <p class="view-header__eyebrow">Betriebliches Nachschlagewerk</p>
        <h1 class="view-header__title">Glossar</h1>
        <p class="view-header__subtitle">
          ${escapeHtml(pluralizeDE(entries.length, 'Begriff', 'Begriffe'))} · alphabetisch sortiert
        </p>
      </div>
      <div class="view-header__actions">
        ${modeSwitchHtml}
        <button type="button" class="btn btn--primary btn--sm" data-action-new-term>
          ${ICONS.plus}
          <span>Neuer Begriff</span>
        </button>
      </div>
    </section>

    ${
      activeMode === 'list'
        ? `
          <div class="search-bar-wrap">
            <span class="search-bar__icon">${ICONS.search}</span>
            <input
              type="search"
              id="input-glossary-search"
              class="form-control search-bar__input"
              placeholder="Begriffe und Erklärungen durchsuchen…"
              value="${escapeHtml(searchQuery)}"
              aria-label="Glossar durchsuchen"
            >
          </div>
          <div id="glossary-list-host">${renderListBody(searchQuery)}</div>
        `
        : `<div id="glossary-quiz-host">${renderQuizBody()}</div>`
    }
  `;

  const bindListEvents = (scope) => {
    scope.querySelectorAll('[data-action-new-term]').forEach((btn) => {
      btn.addEventListener('click', () => {
        openTermFormModal({ entry: null, onSaved: reloadView });
      });
    });

    scope.querySelectorAll('[data-open-photo]').forEach((btn) => {
      btn.addEventListener('click', (event) => {
        event.stopPropagation();
        const entry = entries.find((e) => e.id === btn.dataset.openPhoto);
        if (entry && entry.photoBlob instanceof Blob) {
          openImageLightbox({
            blob: entry.photoBlob,
            title: entry.term,
            subtitle: entry.photoName || 'Foto zum Begriff'
          });
        }
      });
    });

    scope.querySelectorAll('[data-edit-term]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const entry = entries.find((e) => e.id === btn.dataset.editTerm);
        if (!entry) return;
        openTermFormModal({ entry, onSaved: reloadView });
      });
    });

    scope.querySelectorAll('[data-delete-term]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const entry = entries.find((e) => e.id === btn.dataset.deleteTerm);
        if (!entry) return;
        const confirmed = await showConfirmDialog({
          title: `„${entry.term}“ löschen?`,
          message:
            'Der Eintrag wird in den Papierkorb verschoben und kann dort innerhalb von 14 Tagen wiederhergestellt werden.',
          confirmText: 'In den Papierkorb',
          cancelText: 'Abbrechen',
          destructive: true
        });
        if (!confirmed) return;

        await softDeleteRecord(STORES.FREMDWOERTER, entry.id);
        showToast(`„${entry.term}“ in den Papierkorb verschoben.`, { tone: 'info' });
        await reloadView();
      });
    });
  };

  // Header-Buttons & Modus-Umschalter
  const headerEl = container.querySelector('.view-header');
  if (headerEl) {
    headerEl.querySelectorAll('[data-action-new-term]').forEach((btn) => {
      btn.addEventListener('click', () => {
        openTermFormModal({ entry: null, onSaved: reloadView });
      });
    });

    headerEl.querySelectorAll('[data-set-mode]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const nextMode = btn.dataset.setMode === 'quiz' ? 'quiz' : 'list';
        if (nextMode === activeMode) return;
        activeMode = nextMode;
        quizRevealed = false;
        reloadView();
      });
    });
  }

  if (activeMode === 'list') {
    const listHost = container.querySelector('#glossary-list-host');
    const searchInput = container.querySelector('#input-glossary-search');
    if (listHost) bindListEvents(listHost);

    if (searchInput && listHost) {
      searchInput.addEventListener('input', () => {
        searchQuery = searchInput.value;
        // Alte Thumbnail-URLs freigeben und gefilterte Liste neu aufbauen
        while (activeObjectUrls.length > 0) {
          URL.revokeObjectURL(activeObjectUrls.pop());
        }
        listHost.innerHTML = renderListBody(searchQuery);
        bindListEvents(listHost);
      });
    }
  } else {
    const quizHost = container.querySelector('#glossary-quiz-host');
    if (quizHost) {
      bindListEvents(quizHost);

      const cardEl = quizHost.querySelector('#flashcard-surface');
      const prevBtn = quizHost.querySelector('#btn-quiz-prev');
      const nextBtn = quizHost.querySelector('#btn-quiz-next');
      const randomBtn = quizHost.querySelector('#btn-quiz-random');

      const toggleReveal = () => {
        quizRevealed = !quizRevealed;
        reloadView();
      };

      const goPrev = () => {
        if (entries.length <= 1) return;
        quizIndex = (quizIndex - 1 + entries.length) % entries.length;
        quizRevealed = false;
        reloadView();
      };

      const goNext = () => {
        if (entries.length <= 1) return;
        quizIndex = (quizIndex + 1) % entries.length;
        quizRevealed = false;
        reloadView();
      };

      const goRandom = () => {
        if (entries.length <= 1) return;
        let nextIdx = quizIndex;
        while (nextIdx === quizIndex) {
          nextIdx = Math.floor(Math.random() * entries.length);
        }
        quizIndex = nextIdx;
        quizRevealed = false;
        reloadView();
      };

      if (cardEl) {
        cardEl.addEventListener('click', (event) => {
          if (event.target.closest('[data-open-photo]')) return;
          toggleReveal();
        });
        cardEl.addEventListener('keydown', (event) => {
          if (event.key === 'Enter' || event.key === ' ') {
            event.preventDefault();
            toggleReveal();
          }
        });
      }

      if (prevBtn) prevBtn.addEventListener('click', goPrev);
      if (nextBtn) nextBtn.addEventListener('click', goNext);
      if (randomBtn) randomBtn.addEventListener('click', goRandom);

      quizKeyHandler = (event) => {
        const modalOpen = Boolean(document.querySelector('#modal-root .modal-backdrop'));
        if (modalOpen) return;
        const tag = document.activeElement?.tagName;
        if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return;

        if (event.key === 'ArrowRight') {
          event.preventDefault();
          goNext();
        } else if (event.key === 'ArrowLeft') {
          event.preventDefault();
          goPrev();
        }
      };
      document.addEventListener('keydown', quizKeyHandler);
    }
  }
}
