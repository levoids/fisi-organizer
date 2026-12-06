/**
 * Geteilte Dateien:
 * - Zentrale Sammlung geteilter Dateien & Live-Links aller Formate
 *   (Excel/Sheets, Word/Docs, PDFs, Präsentationen, Bilder, Google Drive, SharePoint/OneDrive)
 * - Live-Vorschau auf jeder Karte & in Großansicht, die sich bei jedem App-Start automatisch aktualisiert
 * - Gespeichert in STORES.EXCEL (kind: 'link') für nahtlose Abwärtskompatibilität mit Google Drive (tabellen.json)
 */

import { STORES, getActiveRecords, saveRecord, softDeleteRecord } from '../db.js';
import { pluralizeDE } from '../date-utils.js';
import { ICONS, escapeHtml, preserveScrollDuring, showConfirmDialog, showToast } from '../ui.js';

let searchQuery = '';
let previewSessionNonce = Date.now();

const FILE_CATEGORIES = Object.freeze([
  { value: 'auto', label: 'Automatisch erkennen' },
  { value: 'Tabelle', label: 'Tabelle (Excel / Sheets)' },
  { value: 'Dokument', label: 'Dokument (Word / Docs)' },
  { value: 'PDF', label: 'PDF-Dokument' },
  { value: 'Präsentation', label: 'Präsentation (PowerPoint / Slides)' },
  { value: 'Bild', label: 'Bild / Foto' },
  { value: 'Datei', label: 'Sonstige Datei' }
]);

function normalizeExternalUrl(rawUrl) {
  const trimmed = String(rawUrl || '').trim();
  if (!trimmed) return '';
  if (/^https?:\/\//i.test(trimmed)) return trimmed;
  return `https://${trimmed}`;
}

function appendCacheBuster(rawUrl, nonce) {
  try {
    const u = new URL(rawUrl);
    u.searchParams.set('_fisi_t', String(nonce));
    return u.toString();
  } catch {
    return rawUrl;
  }
}

function extractHostLabel(rawUrl) {
  try {
    return new URL(rawUrl).hostname.replace(/^www\./i, '');
  } catch {
    return rawUrl || '';
  }
}

function detectFileCategory(url, manualCategory = 'auto') {
  if (manualCategory && manualCategory !== 'auto') return manualCategory;
  const low = String(url || '').toLowerCase();
  if (low.includes('docs.google.com/spreadsheets') || /\.(xlsx|xls|csv|ods)(\?|#|$)/i.test(low)) {
    return 'Tabelle';
  }
  if (low.includes('docs.google.com/document') || /\.(docx|doc|odt|rtf|txt|md)(\?|#|$)/i.test(low)) {
    return 'Dokument';
  }
  if (low.includes('docs.google.com/presentation') || /\.(pptx|ppt|odp)(\?|#|$)/i.test(low)) {
    return 'Präsentation';
  }
  if (/\.pdf(\?|#|$)/i.test(low)) {
    return 'PDF';
  }
  if (/\.(png|jpe?g|webp|gif|svg|avif|bmp)(\?|#|$)/i.test(low)) {
    return 'Bild';
  }
  return 'Datei';
}

/**
 * Erzeugt eine Live-Vorschau-Konfiguration für eine geteilte Datei-URL,
 * die bei jedem App-Start frisch vom Server geladen wird.
 */
function buildLivePreviewSpec(item, nonce) {
  const url = normalizeExternalUrl(item?.url || '');
  if (!url) return { mode: 'none', category: 'Datei', embedUrl: '' };

  const category = detectFileCategory(url, item?.fileCategory || 'auto');

  // 1. Google Sheets
  const gSheet = url.match(/docs\.google\.com\/spreadsheets\/d\/([a-zA-Z0-9_-]+)/i);
  if (gSheet) {
    return {
      mode: 'iframe',
      category: 'Tabelle',
      embedUrl: `https://docs.google.com/spreadsheets/d/${gSheet[1]}/preview?rm=minimal&_fisi_t=${nonce}`
    };
  }

  // 2. Google Docs
  const gDoc = url.match(/docs\.google\.com\/document\/d\/([a-zA-Z0-9_-]+)/i);
  if (gDoc) {
    return {
      mode: 'iframe',
      category: 'Dokument',
      embedUrl: `https://docs.google.com/document/d/${gDoc[1]}/preview?_fisi_t=${nonce}`
    };
  }

  // 3. Google Slides
  const gSlide = url.match(/docs\.google\.com\/presentation\/d\/([a-zA-Z0-9_-]+)/i);
  if (gSlide) {
    return {
      mode: 'iframe',
      category: 'Präsentation',
      embedUrl: `https://docs.google.com/presentation/d/${gSlide[1]}/embed?start=false&loop=false&_fisi_t=${nonce}`
    };
  }

  // 4. Google Drive Datei (PDF, Office, Bild, Video etc.)
  const gDriveFile =
    url.match(/drive\.google\.com\/file\/d\/([a-zA-Z0-9_-]+)/i) ||
    url.match(/drive\.google\.com\/open\?[^#]*id=([a-zA-Z0-9_-]+)/i);
  if (gDriveFile) {
    return {
      mode: 'iframe',
      category,
      embedUrl: `https://drive.google.com/file/d/${gDriveFile[1]}/preview?_fisi_t=${nonce}`
    };
  }

  // 5. Direktes Bild
  if (category === 'Bild' || /\.(png|jpe?g|webp|gif|svg|avif|bmp)(\?|#|$)/i.test(url)) {
    return {
      mode: 'image',
      category: 'Bild',
      embedUrl: appendCacheBuster(url, nonce)
    };
  }

  // 6. Direkte Office-Datei (.xlsx/.docx/.pptx) über Office-Web-Viewer
  if (/\.(xlsx|xls|docx|doc|pptx|ppt)(\?|#|$)/i.test(url)) {
    const freshSrc = appendCacheBuster(url, nonce);
    return {
      mode: 'iframe',
      category,
      embedUrl: `https://view.officeapps.live.com/op/embed.aspx?src=${encodeURIComponent(freshSrc)}`
    };
  }

  // 7. Direktes PDF oder SharePoint / OneDrive / sonstige Web-Vorschau
  return {
    mode: 'iframe',
    category,
    embedUrl: appendCacheBuster(url, nonce)
  };
}

function openSharedFileModal({ item = null, onSaved }) {
  const root = document.getElementById('modal-root');
  if (!root) return;

  const previouslyFocused = document.activeElement;
  const isEdit = Boolean(item?.id);
  const currentCat = item?.fileCategory || 'auto';

  const backdrop = document.createElement('div');
  backdrop.className = 'modal-backdrop';
  backdrop.innerHTML = `
    <form class="modal-dialog modal-dialog--note" role="dialog" aria-modal="true" aria-labelledby="shared-file-modal-title">
      <div class="preview-modal__header">
        <div>
          <h2 id="shared-file-modal-title" class="modal-dialog__title">
            ${isEdit ? 'Geteilte Datei bearbeiten' : 'Geteilte Datei hinzufügen'}
          </h2>
          <p class="preview-modal__subtitle">
            Excel, Word, PDF, Präsentationen, Bilder oder Cloud-Links mit Live-Vorschau.
          </p>
        </div>
        <button type="button" class="btn btn--ghost btn--sm" data-sf-close>Schließen</button>
      </div>

      <div class="form-field" style="margin-top: 1rem;">
        <label class="form-label" for="sf-title">Titel</label>
        <input
          type="text"
          id="sf-title"
          class="form-control"
          required
          autocomplete="off"
          value="${escapeHtml(item?.title || '')}"
        >
      </div>

      <div class="form-field" style="margin-top: 0.85rem;">
        <label class="form-label" for="sf-url">Datei-Link (URL)</label>
        <input
          type="url"
          id="sf-url"
          class="form-control"
          required
          autocomplete="off"
          spellcheck="false"
          value="${escapeHtml(item?.url || '')}"
        >
      </div>

      <div class="form-field" style="margin-top: 0.85rem;">
        <label class="form-label" for="sf-category">Dateityp</label>
        <select id="sf-category" class="form-control">
          ${FILE_CATEGORIES.map(
            (cat) => `
              <option value="${escapeHtml(cat.value)}" ${cat.value === currentCat ? 'selected' : ''}>
                ${escapeHtml(cat.label)}
              </option>
            `
          ).join('')}
        </select>
      </div>

      <div class="form-field" style="margin-top: 0.85rem;">
        <label class="form-label" for="sf-note">Notiz (optional)</label>
        <textarea id="sf-note" class="form-control" rows="2">${escapeHtml(item?.note || '')}</textarea>
      </div>

      <div class="modal-dialog__actions">
        <button type="button" class="btn btn--secondary" data-sf-close>Abbrechen</button>
        <button type="submit" class="btn btn--primary">${isEdit ? 'Speichern' : 'Hinzufügen'}</button>
      </div>
    </form>
  `;

  root.innerHTML = '';
  root.appendChild(backdrop);

  const form = backdrop.querySelector('form');
  const titleInput = backdrop.querySelector('#sf-title');
  const urlInput = backdrop.querySelector('#sf-url');
  const catSelect = backdrop.querySelector('#sf-category');
  const noteInput = backdrop.querySelector('#sf-note');

  requestAnimationFrame(() => {
    backdrop.classList.add('is-visible');
    if (titleInput) titleInput.focus({ preventScroll: true });
  });

  const close = () => {
    document.removeEventListener('keydown', onKeyDown);
    backdrop.classList.remove('is-visible');
    window.setTimeout(() => {
      if (backdrop.parentNode === root) root.innerHTML = '';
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
  document.addEventListener('keydown', onKeyDown);

  backdrop.addEventListener('click', (event) => {
    if (event.target === backdrop || event.target.closest('[data-sf-close]')) {
      close();
    }
  });

  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    const title = titleInput.value.trim();
    const url = normalizeExternalUrl(urlInput.value);
    const chosenCat = catSelect.value || 'auto';
    const note = noteInput.value.trim();

    if (!title) {
      titleInput.focus({ preventScroll: true });
      return;
    }
    if (!url) {
      urlInput.focus({ preventScroll: true });
      return;
    }

    const detectedCat = detectFileCategory(url, chosenCat);
    const record = isEdit
      ? { ...item, kind: 'link', title, url, fileCategory: detectedCat, note }
      : { kind: 'link', title, url, fileCategory: detectedCat, note };

    try {
      await saveRecord(STORES.EXCEL, record);
      previewSessionNonce = Date.now();
      showToast(isEdit ? 'Geteilte Datei aktualisiert.' : `„${title}“ hinzugefügt.`, {
        tone: 'success'
      });
      close();
      await onSaved();
    } catch (err) {
      console.error('[Geteilte Dateien] Speichern fehlgeschlagen:', err);
      showToast('Datei konnte nicht gespeichert werden.', { tone: 'danger' });
    }
  });
}

function openSharedFilePreviewModal(item, nonce) {
  const root = document.getElementById('modal-root');
  if (!root || !item) return;

  const previouslyFocused = document.activeElement;
  const spec = buildLivePreviewSpec(item, nonce);
  const safeUrl = normalizeExternalUrl(item.url);

  const previewHtml =
    spec.mode === 'image'
      ? `<img src="${escapeHtml(spec.embedUrl)}" alt="${escapeHtml(item.title)}" class="shared-preview-modal__img">`
      : `<iframe
          src="${escapeHtml(spec.embedUrl)}"
          class="shared-preview-modal__frame"
          title="${escapeHtml(item.title)}"
          referrerpolicy="no-referrer-when-downgrade"
          allowfullscreen
        ></iframe>`;

  const backdrop = document.createElement('div');
  backdrop.className = 'modal-backdrop';
  backdrop.innerHTML = `
    <div class="modal-dialog modal-dialog--preview" role="dialog" aria-modal="true" aria-labelledby="sf-preview-title">
      <div class="preview-modal__header">
        <div class="preview-modal__meta">
          <h2 id="sf-preview-title" class="modal-dialog__title">${escapeHtml(item.title)}</h2>
          <p class="preview-modal__subtitle">${escapeHtml(spec.category)} · ${escapeHtml(extractHostLabel(safeUrl))}</p>
        </div>
        <div class="shared-preview-modal__actions">
          <a href="${escapeHtml(safeUrl)}" target="_blank" rel="noopener noreferrer" class="btn btn--primary btn--sm">
            ${ICONS.externalLink}
            <span>Im Browser öffnen</span>
          </a>
          <button type="button" class="btn btn--ghost btn--sm" data-sf-preview-close>Schließen</button>
        </div>
      </div>
      <div class="shared-preview-modal__body">
        ${previewHtml}
      </div>
    </div>
  `;

  root.innerHTML = '';
  root.appendChild(backdrop);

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

  const onKeyDown = (event) => {
    if (event.key === 'Escape') {
      event.preventDefault();
      close();
    }
  };
  document.addEventListener('keydown', onKeyDown);

  backdrop.addEventListener('click', (event) => {
    if (event.target === backdrop || event.target.closest('[data-sf-preview-close]')) {
      close();
    }
  });

  requestAnimationFrame(() => backdrop.classList.add('is-visible'));
}

export async function renderExcelView(container, context) {
  const allItems = await getActiveRecords(STORES.EXCEL);
  const sharedFiles = allItems
    .filter((item) => item.kind === 'link')
    .sort((a, b) => String(b.updatedAt || '').localeCompare(String(a.updatedAt || '')));

  const renderGridHtml = () => {
    const q = searchQuery.trim().toLowerCase();
    const filtered = q
      ? sharedFiles.filter((item) => {
          const hay = `${item.title || ''} ${item.fileCategory || ''} ${item.url || ''} ${item.note || ''}`.toLowerCase();
          return hay.includes(q);
        })
      : sharedFiles;

    if (sharedFiles.length === 0) {
      return `
        <section class="empty-state">
          <span class="empty-state__icon">${ICONS.sharedFiles}</span>
          <h2 class="empty-state__title">Noch keine geteilten Dateien</h2>
          <p class="empty-state__desc">
            Verknüpfe Excel-Tabellen, Dokumente, PDFs, Präsentationen oder Bilder mit automatischer Live-Vorschau.
          </p>
        </section>
      `;
    }

    if (filtered.length === 0) {
      return `
        <section class="empty-state">
          <span class="empty-state__icon">${ICONS.search}</span>
          <h2 class="empty-state__title">Keine passende Datei gefunden</h2>
          <p class="empty-state__desc">
            Keine geteilte Datei passt zu „${escapeHtml(searchQuery.trim())}“.
          </p>
        </section>
      `;
    }

    return `
      <div class="shared-files-grid" role="list">
        ${filtered
          .map((item) => {
            const safeUrl = normalizeExternalUrl(item.url);
            const spec = buildLivePreviewSpec(item, previewSessionNonce);
            const host = extractHostLabel(safeUrl);
            const previewEl =
              spec.mode === 'image'
                ? `<img src="${escapeHtml(spec.embedUrl)}" alt="${escapeHtml(item.title)}" class="shared-file-card__img" loading="lazy">`
                : `<iframe
                    src="${escapeHtml(spec.embedUrl)}"
                    class="shared-file-card__frame"
                    title="${escapeHtml(item.title)}"
                    loading="lazy"
                    referrerpolicy="no-referrer-when-downgrade"
                  ></iframe>`;

            return `
              <article class="card shared-file-card" role="listitem">
                <div class="shared-file-card__head">
                  <div class="shared-file-card__meta">
                    <h2 class="shared-file-card__title">${escapeHtml(item.title || 'Unbenannte Datei')}</h2>
                    <div class="shared-file-card__sub">
                      <span class="shared-file-card__badge">${escapeHtml(spec.category)}</span>
                      <span class="shared-file-card__host">${escapeHtml(host)}</span>
                    </div>
                  </div>
                  <div class="shared-file-card__icon-actions">
                    <button
                      type="button"
                      class="btn btn--ghost btn--sm btn--icon-only"
                      data-sf-preview="${escapeHtml(item.id)}"
                      title="Großansicht"
                      aria-label="Großansicht öffnen"
                    >
                      ${ICONS.eye}
                    </button>
                    <button
                      type="button"
                      class="btn btn--ghost btn--sm btn--icon-only"
                      data-sf-edit="${escapeHtml(item.id)}"
                      title="Bearbeiten"
                      aria-label="Bearbeiten"
                    >
                      ${ICONS.edit}
                    </button>
                    <button
                      type="button"
                      class="btn btn--ghost btn--sm btn--icon-danger"
                      data-sf-delete="${escapeHtml(item.id)}"
                      title="Löschen"
                      aria-label="Löschen"
                    >
                      ${ICONS.papierkorb}
                    </button>
                  </div>
                </div>

                <div class="shared-file-card__preview">
                  ${previewEl}
                </div>

                ${item.note ? `<p class="shared-file-card__note">${escapeHtml(item.note)}</p>` : ''}

                <div class="shared-file-card__footer">
                  <a
                    href="${escapeHtml(safeUrl)}"
                    target="_blank"
                    rel="noopener noreferrer"
                    class="btn btn--secondary btn--sm"
                  >
                    ${ICONS.externalLink}
                    <span>Öffnen</span>
                  </a>
                </div>
              </article>
            `;
          })
          .join('')}
      </div>
    `;
  };

  container.innerHTML = `
    <section class="view-header">
      <div>
        <p class="view-header__eyebrow">Live-Links &amp; Vorschau</p>
        <h1 class="view-header__title">Geteilte Dateien</h1>
        <p class="view-header__subtitle">
          ${
            sharedFiles.length > 0
              ? `${pluralizeDE(sharedFiles.length, 'geteilte Datei', 'geteilte Dateien')} · Vorschau aktualisiert bei jedem Start`
              : 'Geteilte Dateien und Links mit automatischer Live-Vorschau.'
          }
        </p>
      </div>
      <div class="view-header__actions">
        ${
          sharedFiles.length > 0
            ? `
              <button type="button" class="btn btn--secondary btn--sm" id="btn-sf-refresh-previews">
                ${ICONS.refresh}
                <span>Aktualisieren</span>
              </button>
            `
            : ''
        }
        <button type="button" class="btn btn--primary btn--sm" id="btn-sf-add">
          ${ICONS.plus}
          <span>Datei hinzufügen</span>
        </button>
      </div>
    </section>

    ${
      sharedFiles.length > 0
        ? `
          <div class="search-bar-wrap">
            <span class="search-bar__icon">${ICONS.search}</span>
            <input
              type="search"
              id="input-sf-search"
              class="form-control search-bar__input"
              value="${escapeHtml(searchQuery)}"
              aria-label="Geteilte Dateien durchsuchen"
            >
            <button
              type="button"
              class="btn btn--ghost btn--sm search-bar__clear"
              id="btn-clear-sf-search"
              ${searchQuery ? '' : 'hidden'}
            >
              Zurücksetzen
            </button>
          </div>
        `
        : ''
    }

    <section id="sf-list-host" aria-label="Geteilte Dateien">
      ${renderGridHtml()}
    </section>
  `;

  const reloadView = () =>
    preserveScrollDuring(container, () => renderExcelView(container, context));

  const listHost = container.querySelector('#sf-list-host');
  const searchInput = container.querySelector('#input-sf-search');
  const clearBtn = container.querySelector('#btn-clear-sf-search');
  const addBtn = container.querySelector('#btn-sf-add');
  const refreshBtn = container.querySelector('#btn-sf-refresh-previews');

  const bindListEvents = () => {
    if (!listHost) return;

    listHost.querySelectorAll('[data-sf-preview]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const item = sharedFiles.find((f) => f.id === btn.dataset.sfPreview);
        if (item) openSharedFilePreviewModal(item, previewSessionNonce);
      });
    });

    listHost.querySelectorAll('[data-sf-edit]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const item = sharedFiles.find((f) => f.id === btn.dataset.sfEdit);
        if (item) openSharedFileModal({ item, onSaved: reloadView });
      });
    });

    listHost.querySelectorAll('[data-sf-delete]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const item = sharedFiles.find((f) => f.id === btn.dataset.sfDelete);
        if (!item) return;
        const confirmed = await showConfirmDialog({
          title: `„${item.title}“ entfernen?`,
          message: 'Der Eintrag wird für 14 Tage in den Papierkorb verschoben.',
          confirmText: 'In den Papierkorb',
          destructive: true
        });
        if (!confirmed) return;
        await softDeleteRecord(STORES.EXCEL, item.id);
        showToast('In den Papierkorb verschoben.', { tone: 'info' });
        await reloadView();
      });
    });
  };
  bindListEvents();

  if (addBtn) {
    addBtn.addEventListener('click', () => {
      openSharedFileModal({ item: null, onSaved: reloadView });
    });
  }

  if (refreshBtn) {
    refreshBtn.addEventListener('click', async () => {
      previewSessionNonce = Date.now();
      if (listHost) {
        listHost.innerHTML = renderGridHtml();
        bindListEvents();
      }
      showToast('Vorschauen aktualisiert.', { tone: 'success' });
    });
  }

  if (searchInput && listHost) {
    searchInput.addEventListener('input', () => {
      searchQuery = searchInput.value;
      if (clearBtn) clearBtn.hidden = !searchQuery;
      listHost.innerHTML = renderGridHtml();
      bindListEvents();
    });
  }

  if (clearBtn && searchInput && listHost) {
    clearBtn.addEventListener('click', () => {
      searchQuery = '';
      searchInput.value = '';
      clearBtn.hidden = true;
      listHost.innerHTML = renderGridHtml();
      bindListEvents();
      searchInput.focus({ preventScroll: true });
    });
  }
}
