/**
 * Gemeinsame UI-Hilfsfunktionen: HTML-Escaping, Toast-Meldungen,
 * Bestätigungs-Modal und minimalistische Inline-SVG-Icons.
 */

/**
 * Escapet Benutzereingaben sicher für HTML-Templates.
 * @param {unknown} value
 * @returns {string}
 */
export function escapeHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/**
 * Entfernt bei einzeiligen/einsätzigen Toast-Hinweisen den abschließenden Punkt,
 * behält ihn aber bei mehrsätzigen Hinweisen bei.
 * @param {string} message
 * @returns {string}
 */
function formatToastMessage(message) {
  const text = String(message ?? '').trim();
  if (!text.endsWith('.') || text.endsWith('..')) return text;

  const withoutEndDot = text.slice(0, -1);
  // Abkürzungen wie „z. B.“ oder „d. h.“ nicht als Satzende zählen
  const normalized = withoutEndDot.replace(/\b(?:z|d|u|s|o|v)\.\s+(?=[A-ZÄÖÜ]\.)/gi, '');
  const hasMultipleSentences = /[.!?]\s+[A-ZÄÖÜ„"]/.test(normalized);

  return hasMultipleSentences ? text : withoutEndDot;
}

/**
 * Zeigt eine dezente Toast-Benachrichtigung an.
 * @param {string} message
 * @param {{ tone?: 'info' | 'success' | 'warning' | 'danger', duration?: number }} [options]
 */
export function showToast(message, options = {}) {
  const { tone = 'info', duration = 3600 } = options;
  const container = document.getElementById('toast-container');
  if (!container) return;

  const formattedMessage = formatToastMessage(message);
  const toast = document.createElement('div');
  toast.className = `toast toast--${tone}`;
  toast.setAttribute('role', 'status');
  toast.setAttribute('aria-live', 'polite');
  toast.innerHTML = `
    <span class="toast__dot" aria-hidden="true"></span>
    <span class="toast__message">${escapeHtml(formattedMessage)}</span>
  `;

  container.appendChild(toast);

  // Einblenden im nächsten Frame für flüssige Transition
  requestAnimationFrame(() => {
    toast.classList.add('is-visible');
  });

  const removeToast = () => {
    toast.classList.remove('is-visible');
    window.setTimeout(() => toast.remove(), 220);
  };

  window.setTimeout(removeToast, duration);
}

/**
 * Führt ein Neu-Rendern eines Containers aus, ohne dass der Browser dabei die Scroll-Position
 * durch kurzzeitiges Schrumpfen des DOMs auf 0 zurücksetzt („Hoch-Teleportieren“).
 * @param {HTMLElement | null} container
 * @param {() => Promise<unknown> | unknown} renderFn
 */
export async function preserveScrollDuring(container, renderFn) {
  const prevScrollY = window.scrollY;
  const prevMinHeight = container ? container.style.minHeight : '';
  let userScrolled = false;
  const markUserScrolled = () => {
    userScrolled = true;
  };
  window.addEventListener('wheel', markUserScrolled, { passive: true, once: true });
  window.addEventListener('touchmove', markUserScrolled, { passive: true, once: true });
  if (container && container.offsetHeight > 0) {
    container.style.minHeight = `${container.offsetHeight}px`;
  }
  try {
    return await renderFn();
  } finally {
    if (!userScrolled) {
      window.scrollTo({ top: prevScrollY, behavior: 'instant' });
    }
    requestAnimationFrame(() => {
      window.removeEventListener('wheel', markUserScrolled);
      window.removeEventListener('touchmove', markUserScrolled);
      if (!userScrolled) {
        window.scrollTo({ top: prevScrollY, behavior: 'instant' });
      }
      if (container) {
        container.style.minHeight = prevMinHeight;
      }
      if (!userScrolled) {
        window.scrollTo({ top: prevScrollY, behavior: 'instant' });
      }
    });
  }
}

/**
 * Öffnet ein barrierefreies In-App-Bestätigungsmodal (ersetzt window.confirm).
 * @param {{
 *   title: string,
 *   message: string,
 *   detailsHtml?: string,
 *   confirmText?: string,
 *   confirmLabel?: string,
 *   cancelText?: string,
 *   destructive?: boolean,
 *   danger?: boolean
 * }} config
 * @returns {Promise<boolean>}
 */
export function showConfirmDialog(config) {
  const {
    title,
    message,
    detailsHtml = '',
    confirmText = config.confirmLabel || 'Bestätigen',
    cancelText = 'Abbrechen',
    destructive = Boolean(config.danger)
  } = config;

  const root = document.getElementById('modal-root');
  if (!root) {
    return Promise.resolve(false);
  }

  return new Promise((resolve) => {
    const previouslyFocused = document.activeElement;

    const backdrop = document.createElement('div');
    backdrop.className = 'modal-backdrop';
    backdrop.innerHTML = `
      <div class="modal-dialog" role="alertdialog" aria-modal="true" aria-labelledby="modal-title" aria-describedby="modal-desc">
        <h2 id="modal-title" class="modal-dialog__title">${escapeHtml(title)}</h2>
        <p id="modal-desc" class="modal-dialog__message">${escapeHtml(message)}</p>
        ${detailsHtml ? `<div class="modal-dialog__details">${detailsHtml}</div>` : ''}
        <div class="modal-dialog__actions">
          <button type="button" class="btn btn--secondary" data-modal-action="cancel">${escapeHtml(cancelText)}</button>
          <button type="button" class="btn ${destructive ? 'btn--danger' : 'btn--primary'}" data-modal-action="confirm">${escapeHtml(confirmText)}</button>
        </div>
      </div>
    `;

    root.innerHTML = '';
    root.appendChild(backdrop);

    requestAnimationFrame(() => {
      backdrop.classList.add('is-visible');
      const confirmBtn = backdrop.querySelector('[data-modal-action="confirm"]');
      if (confirmBtn) confirmBtn.focus({ preventScroll: true });
    });

    const cleanup = (result) => {
      document.removeEventListener('keydown', onKeyDown);
      backdrop.classList.remove('is-visible');
      window.setTimeout(() => {
        if (backdrop.parentNode === root) {
          root.innerHTML = '';
        }
        if (previouslyFocused && typeof previouslyFocused.focus === 'function') {
          previouslyFocused.focus({ preventScroll: true });
        }
        resolve(result);
      }, 160);
    };

    const onKeyDown = (event) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        cleanup(false);
      }
    };

    document.addEventListener('keydown', onKeyDown);

    backdrop.addEventListener('click', (event) => {
      if (event.target === backdrop) {
        cleanup(false);
        return;
      }
      const actionBtn = event.target.closest('[data-modal-action]');
      if (!actionBtn) return;
      cleanup(actionBtn.dataset.modalAction === 'confirm');
    });
  });
}

/**
 * Öffnet ein schlichtes In-App-Eingabemodal (z. B. Ordner anlegen / umbenennen).
 * @param {{
 *   title: string,
 *   label: string,
 *   initialValue?: string,
 *   placeholder?: string,
 *   confirmText?: string,
 *   cancelText?: string
 * }} config
 * @returns {Promise<string | null>}
 */
export function showInputDialog(config) {
  const {
    title,
    label,
    initialValue = '',
    placeholder = '',
    confirmText = 'Speichern',
    cancelText = 'Abbrechen'
  } = config;

  const root = document.getElementById('modal-root');
  if (!root) {
    return Promise.resolve(null);
  }

  return new Promise((resolve) => {
    const previouslyFocused = document.activeElement;
    const backdrop = document.createElement('div');
    backdrop.className = 'modal-backdrop';
    backdrop.innerHTML = `
      <form class="modal-dialog" role="dialog" aria-modal="true" aria-labelledby="input-modal-title">
        <h2 id="input-modal-title" class="modal-dialog__title">${escapeHtml(title)}</h2>
        <div class="form-field" style="margin-top: 0.9rem;">
          <label class="form-label" for="input-modal-field">${escapeHtml(label)}</label>
          <input
            type="text"
            id="input-modal-field"
            class="form-control"
            value="${escapeHtml(initialValue)}"
            required
            autocomplete="off"
          >
        </div>
        <div class="modal-dialog__actions">
          <button type="button" class="btn btn--secondary" data-modal-action="cancel">${escapeHtml(cancelText)}</button>
          <button type="submit" class="btn btn--primary">${escapeHtml(confirmText)}</button>
        </div>
      </form>
    `;

    root.innerHTML = '';
    root.appendChild(backdrop);

    const form = backdrop.querySelector('form');
    const input = backdrop.querySelector('#input-modal-field');

    requestAnimationFrame(() => {
      backdrop.classList.add('is-visible');
      if (input) {
        input.focus({ preventScroll: true });
        input.select();
      }
    });

    const cleanup = (result) => {
      document.removeEventListener('keydown', onKeyDown);
      backdrop.classList.remove('is-visible');
      window.setTimeout(() => {
        if (backdrop.parentNode === root) {
          root.innerHTML = '';
        }
        if (previouslyFocused && typeof previouslyFocused.focus === 'function') {
          previouslyFocused.focus({ preventScroll: true });
        }
        resolve(result);
      }, 160);
    };

    const onKeyDown = (event) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        cleanup(null);
      }
    };

    document.addEventListener('keydown', onKeyDown);

    backdrop.addEventListener('click', (event) => {
      if (event.target === backdrop || event.target.closest('[data-modal-action="cancel"]')) {
        cleanup(null);
      }
    });

    if (form && input) {
      form.addEventListener('submit', (event) => {
        event.preventDefault();
        const trimmed = input.value.trim();
        if (!trimmed) {
          input.focus();
          return;
        }
        cleanup(trimmed);
      });
    }
  });
}

/**
 * Minimalistische Line-Icons (Stroke 1.8) für einheitliche Ästhetik.
 */
export const ICONS = Object.freeze({
  home: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 10.5 12 3l9 7.5"/><path d="M5.5 9.5V20a1 1 0 0 0 1 1h4.5v-6h2v6h4.5a1 1 0 0 0 1-1V9.5"/></svg>`,
  berichtsheft: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M5 4h11a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H5a1 1 0 0 1-1-1V5a1 1 0 0 1 1-1Z"/><path d="M8 4v18"/><path d="M11 9h4"/><path d="M11 13h4"/><path d="M11 17h2.5"/></svg>`,
  unterlagen: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 7a2 2 0 0 1 2-2h4.6a2 2 0 0 1 1.4.58L12.4 7H19a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V7Z"/><path d="M8 13h8"/><path d="M8 16.5h5"/></svg>`,
  excel: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="4" width="18" height="16" rx="2"/><path d="M3 10h18"/><path d="M3 15h18"/><path d="M9 4v16"/><path d="M15 10v10"/></svg>`,
  fremdwoerter: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 5.5A2.5 2.5 0 0 1 6.5 3H20v16H6.5A2.5 2.5 0 0 0 4 21.5v-16Z"/><path d="M4 19.5A2.5 2.5 0 0 1 6.5 17H20"/><path d="M9 8h6"/><path d="M9 12h4"/></svg>`,
  papierkorb: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 7h16"/><path d="M9 7V4.8A.8.8 0 0 1 9.8 4h4.4a.8.8 0 0 1 .8.8V7"/><path d="M6.5 7 7.4 19.2A1.8 1.8 0 0 0 9.2 21h5.6a1.8 1.8 0 0 0 1.8-1.8L17.5 7"/><path d="M10 11.5v5"/><path d="M14 11.5v5"/></svg>`,
  einstellungen: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="3.2"/><path d="M19.4 15a1.6 1.6 0 0 0 .32 1.76l.06.06a1.9 1.9 0 0 1-2.68 2.68l-.06-.06a1.6 1.6 0 0 0-1.76-.32 1.6 1.6 0 0 0-.98 1.46V21a1.9 1.9 0 0 1-3.8 0v-.1a1.6 1.6 0 0 0-1-1.46 1.6 1.6 0 0 0-1.76.32l-.06.06a1.9 1.9 0 1 1-2.68-2.68l.06-.06a1.6 1.6 0 0 0 .32-1.76 1.6 1.6 0 0 0-1.46-.98H3a1.9 1.9 0 0 1 0-3.8h.1a1.6 1.6 0 0 0 1.46-1 1.6 1.6 0 0 0-.32-1.76l-.06-.06a1.9 1.9 0 0 1 2.68-2.68l.06.06a1.6 1.6 0 0 0 1.76.32h.04a1.6 1.6 0 0 0 .94-1.46V3a1.9 1.9 0 0 1 3.8 0v.1a1.6 1.6 0 0 0 .98 1.46 1.6 1.6 0 0 0 1.76-.32l.06-.06a1.9 1.9 0 1 1 2.68 2.68l-.06.06a1.6 1.6 0 0 0-.32 1.76v.04a1.6 1.6 0 0 0 1.46.94H21a1.9 1.9 0 0 1 0 3.8h-.1a1.6 1.6 0 0 0-1.5.98Z"/></svg>`,
  bell: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M18 8a6 6 0 1 0-12 0c0 7-3 8.5-3 8.5h18s-3-1.5-3-8.5"/><path d="M10.3 20a1.9 1.9 0 0 0 3.4 0"/></svg>`,
  restore: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 12a9 9 0 1 0 3-6.7L3 8"/><path d="M3 3v5h5"/></svg>`,
  download: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 3v12"/><path d="m7 10 5 5 5-5"/><path d="M4 19h16"/></svg>`,
  upload: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 15V3"/><path d="m7 8 5-5 5 5"/><path d="M4 19h16"/></svg>`,
  arrowRight: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M5 12h14"/><path d="m13 6 6 6-6 6"/></svg>`,
  arrowLeft: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M19 12H5"/><path d="m11 18-6-6 6-6"/></svg>`,
  plus: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 5v14"/><path d="M5 12h14"/></svg>`,
  copy: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="9" y="9" width="11" height="11" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/></svg>`,
  filePdf: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8Z"/><path d="M14 2v6h6"/><path d="M8 13h8"/><path d="M8 17h5"/></svg>`,
  fileText: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8Z"/><path d="M14 2v6h6"/><path d="M8 12h8"/><path d="M8 16h8"/><path d="M8 8h2"/></svg>`,
  fileDoc: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8Z"/><path d="M14 2v6h6"/><path d="M8 13h8"/><path d="M8 17h6"/></svg>`,
  fileSlide: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="4" width="18" height="12" rx="2"/><path d="M12 16v5"/><path d="M8 21h8"/><path d="M8 10h8"/></svg>`,
  fileArchive: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 5a2 2 0 0 1 2-2h12a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V5Z"/><path d="M10 3v18"/><path d="M10 7h4"/><path d="M10 11h4"/><path d="M10 15h4"/></svg>`,
  fileGeneric: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8Z"/><path d="M14 2v6h6"/></svg>`,
  folderPlus: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 7a2 2 0 0 1 2-2h4.6a2 2 0 0 1 1.4.58L12.4 7H19a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V7Z"/><path d="M12 11v6"/><path d="M9 14h6"/></svg>`,
  note: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M5 4h14a1 1 0 0 1 1 1v10.5L15.5 20H5a1 1 0 0 1-1-1V5a1 1 0 0 1 1-1Z"/><path d="M15 20v-4.5a.5.5 0 0 1 .5-.5H20"/><path d="M8 9h8"/><path d="M8 13h5"/></svg>`,
  image: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="4" width="18" height="16" rx="2"/><circle cx="8.5" cy="9.5" r="1.5"/><path d="m21 16-5-5-6 6-3-3-4 4"/></svg>`,
  search: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="11" cy="11" r="7"/><path d="m20 20-3.5-3.5"/></svg>`,
  edit: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 20h9"/><path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4Z"/></svg>`,
  eye: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M2 12s3.8-6.5 10-6.5S22 12 22 12s-3.8 6.5-10 6.5S2 12 2 12Z"/><circle cx="12" cy="12" r="2.8"/></svg>`,
  camera: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 8a2 2 0 0 1 2-2h2.2l1.3-2h5l1.3 2H18a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V8Z"/><circle cx="12" cy="13" r="3.5"/></svg>`,
  shuffle: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M16 3h5v5"/><path d="M4 20 21 3"/><path d="M21 16v5h-5"/><path d="m15 15 6 6"/><path d="M4 4l5 5"/></svg>`,
  cards: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="6" width="14" height="14" rx="2"/><path d="M7 6V4a1 1 0 0 1 1-1h12a1 1 0 0 1 1 1v12a1 1 0 0 1-1 1h-3"/></svg>`,
  externalLink: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M15 3h6v6"/><path d="M10 14 21 3"/><path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6"/></svg>`,
  link: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71"/><path d="M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71"/></svg>`,
  minus: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M5 12h14"/></svg>`,
  cloud: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M17.5 19H7a4.5 4.5 0 0 1-.5-8.97A6 6 0 0 1 18.2 8.5a4 4 0 0 1-.7 10.5Z"/></svg>`,
  refresh: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M21 12a9 9 0 0 0-9-9 9.75 9.75 0 0 0-6.74 2.74L3 8"/><path d="M3 3v5h5"/><path d="M3 12a9 9 0 0 0 9 9 9.75 9.75 0 0 0 6.74-2.74L21 16"/><path d="M16 16h5v5"/></svg>`,
  calendar: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="5" width="18" height="16" rx="2"/><path d="M16 3v4"/><path d="M8 3v4"/><path d="M3 10h18"/><path d="M8 14h2"/><path d="M14 14h2"/><path d="M8 18h2"/></svg>`,
  filter: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><line x1="4" y1="6" x2="20" y2="6"/><line x1="7" y1="12" x2="17" y2="12"/><line x1="10" y1="18" x2="14" y2="18"/></svg>`,
  guide: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M9 5H7a2 2 0 0 0-2 2v12a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V7a2 2 0 0 0-2-2h-2"/><rect x="9" y="3" width="6" height="4" rx="1"/><path d="M9 12h6"/><path d="M9 16h4"/></svg>`,
  homework: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="4" width="18" height="16" rx="2"/><path d="m8 10 2 2 4-4"/><path d="M8 16h8"/></svg>`,
  folder: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 7a2 2 0 0 1 2-2h4.6a2 2 0 0 1 1.4.58L12.4 7H19a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V7Z"/></svg>`,
  database: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><ellipse cx="12" cy="5" rx="8" ry="3"/><path d="M4 5v14c0 1.66 3.58 3 8 3s8-1.34 8-3V5"/><path d="M4 12c0 1.66 3.58 3 8 3s8-1.34 8-3"/></svg>`,
  thoughts: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M9 18h6"/><path d="M10 22h4"/><path d="M12 2a7 7 0 0 0-4 12.7c.6.5 1 1.2 1.1 2h5.8c.1-.8.5-1.5 1.1-2A7 7 0 0 0 12 2Z"/></svg>`,
  sharedFiles: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 12v7a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-7"/><path d="m16 6-4-4-4 4"/><path d="M12 2v13"/></svg>`
});
