/**
 * Medien-, Datei-, Vorschau- und Bildkomprimierungs-Hilfsfunktionen für Phase 3.
 * - Dateigrößen-Formatierung & 25-MB-On-Demand-Erkennung (für späteres Google Drive)
 * - Dateityp-Klassifizierung (Bild, PDF, Text, Word/PowerPoint/ZIP/Sonstiges)
 * - Clientseitige moderate Bildkomprimierung via Canvas für Fremdwörter-Fotos
 * - Vorschau-Modal (Bilder, PDFs, Textdateien) & Vollbild-Foto-Lightbox
 */

import { copyTextToClipboard } from './pdf-export.js';
import { ICONS, escapeHtml, showToast } from './ui.js';

export const MAX_LOCAL_FILE_BYTES = 25 * 1024 * 1024; // 25 MB

const IMAGE_EXTENSIONS = new Set(['png', 'jpg', 'jpeg', 'webp', 'gif', 'bmp', 'svg', 'avif', 'heic']);
const TEXT_EXTENSIONS = new Set([
  'txt', 'md', 'markdown', 'csv', 'tsv', 'json', 'xml', 'yaml', 'yml',
  'log', 'ini', 'conf', 'cfg', 'env', 'sh', 'bash', 'ps1', 'bat', 'cmd',
  'py', 'js', 'mjs', 'cjs', 'ts', 'jsx', 'tsx', 'html', 'htm', 'css',
  'sql', 'c', 'h', 'cpp', 'hpp', 'java', 'cs', 'php', 'rb', 'go', 'rs'
]);

/**
 * Formatiert eine Dateigröße in Bytes lesbar im deutschen Format.
 * @param {number} bytes
 * @returns {string}
 */
export function formatFileSizeDE(bytes) {
  const num = Number(bytes);
  if (!Number.isFinite(num) || num <= 0) return '0 B';
  if (num < 1024) return `${Math.round(num)} B`;
  const kb = num / 1024;
  if (kb < 1024) return `${kb.toFixed(kb >= 100 ? 0 : 1).replace('.', ',')} KB`;
  const mb = kb / 1024;
  if (mb < 1024) return `${mb.toFixed(mb >= 100 ? 0 : 1).replace('.', ',')} MB`;
  const gb = mb / 1024;
  return `${gb.toFixed(2).replace('.', ',')} GB`;
}

/**
 * Prüft, ob eine Datei die 25-MB-Grenze für die spätere On-Demand-Logik überschreitet.
 * @param {number} sizeBytes
 * @returns {boolean}
 */
export function isLargeDriveFile(sizeBytes) {
  return Number(sizeBytes) > MAX_LOCAL_FILE_BYTES;
}

/**
 * Extrahiert die klein geschriebene Dateiendung ohne Punkt.
 * @param {string} fileName
 * @returns {string}
 */
export function getFileExtension(fileName) {
  const name = String(fileName || '').trim();
  const idx = name.lastIndexOf('.');
  if (idx <= 0 || idx === name.length - 1) return '';
  return name.slice(idx + 1).toLowerCase();
}

/**
 * Bestimmt Vorschautyp, Kurz-Badge und passende Kategorie für beliebige Dateitypen.
 * @param {string} fileName
 * @param {string} [mimeType]
 * @returns {{ previewType: 'image' | 'pdf' | 'text' | 'other', badge: string, kindLabel: string, iconKey: string }}
 */
export function classifyFile(fileName, mimeType = '') {
  const ext = getFileExtension(fileName);
  const mime = String(mimeType || '').toLowerCase();

  if (mime.startsWith('image/') || IMAGE_EXTENSIONS.has(ext)) {
    return {
      previewType: 'image',
      badge: ext ? ext.toUpperCase() : 'IMG',
      kindLabel: 'Bild',
      iconKey: 'image'
    };
  }

  if (mime === 'application/pdf' || ext === 'pdf') {
    return {
      previewType: 'pdf',
      badge: 'PDF',
      kindLabel: 'PDF-Dokument',
      iconKey: 'filePdf'
    };
  }

  if (
    mime.startsWith('text/') ||
    mime === 'application/json' ||
    mime === 'application/xml' ||
    mime === 'application/javascript' ||
    TEXT_EXTENSIONS.has(ext)
  ) {
    return {
      previewType: 'text',
      badge: ext ? ext.toUpperCase().slice(0, 5) : 'TXT',
      kindLabel: 'Textdatei',
      iconKey: 'fileText'
    };
  }

  if (ext === 'doc' || ext === 'docx' || ext === 'odt' || ext === 'rtf') {
    return {
      previewType: 'other',
      badge: ext.toUpperCase(),
      kindLabel: 'Word-Dokument',
      iconKey: 'fileDoc'
    };
  }

  if (ext === 'ppt' || ext === 'pptx' || ext === 'odp' || ext === 'key') {
    return {
      previewType: 'other',
      badge: ext.toUpperCase(),
      kindLabel: 'Präsentation',
      iconKey: 'fileSlide'
    };
  }

  if (ext === 'xls' || ext === 'xlsx' || ext === 'ods') {
    return {
      previewType: 'other',
      badge: ext.toUpperCase(),
      kindLabel: 'Tabelle',
      iconKey: 'excel'
    };
  }

  if (['zip', '7z', 'rar', 'tar', 'gz', 'tgz', 'bz2'].includes(ext)) {
    return {
      previewType: 'other',
      badge: ext.toUpperCase(),
      kindLabel: 'Archiv',
      iconKey: 'fileArchive'
    };
  }

  return {
    previewType: 'other',
    badge: ext ? ext.toUpperCase().slice(0, 5) : 'DATEI',
    kindLabel: 'Datei',
    iconKey: 'fileGeneric'
  };
}

/**
 * Startet einen lokalen Download für einen Blob.
 * @param {Blob} blob
 * @param {string} fileName
 */
export function downloadBlobFile(blob, fileName) {
  if (!(blob instanceof Blob)) {
    showToast('Keine lokale Dateiversion zum Herunterladen vorhanden.', { tone: 'warning' });
    return;
  }
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = fileName || 'download';
  document.body.appendChild(link);
  link.click();
  link.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 1500);
}

/**
 * Komprimiert ein hochgeladenes Foto clientseitig moderat (max. Kantenlänge 1400 px, Qualität 0.78),
 * um IndexedDB-Speicher zu schonen, ohne Lesbarkeit/Details zu verlieren.
 * @param {File | Blob} file
 * @param {{ maxDimension?: number, quality?: number }} [options]
 * @returns {Promise<{ blob: Blob, type: string }>}
 */
export async function compressImageBlob(file, options = {}) {
  const { maxDimension = 1400, quality = 0.78 } = options;

  if (!(file instanceof Blob)) {
    throw new Error('Ungültige Bilddatei.');
  }

  // SVGs oder sehr kleine Dateien (< 90 KB) unverändert übernehmen
  if (file.type === 'image/svg+xml' || file.size < 90 * 1024) {
    return { blob: file, type: file.type || 'image/jpeg' };
  }

  const objectUrl = URL.createObjectURL(file);
  try {
    const img = await new Promise((resolve, reject) => {
      const el = new Image();
      el.onload = () => resolve(el);
      el.onerror = () => reject(new Error('Bild konnte nicht dekodiert werden.'));
      el.src = objectUrl;
    });

    const srcWidth = img.naturalWidth || img.width;
    const srcHeight = img.naturalHeight || img.height;
    if (!srcWidth || !srcHeight) {
      return { blob: file, type: file.type || 'image/jpeg' };
    }

    const scale = Math.min(1, maxDimension / Math.max(srcWidth, srcHeight));
    const targetWidth = Math.max(1, Math.round(srcWidth * scale));
    const targetHeight = Math.max(1, Math.round(srcHeight * scale));

    const canvas = document.createElement('canvas');
    canvas.width = targetWidth;
    canvas.height = targetHeight;
    const ctx = canvas.getContext('2d');
    if (!ctx) {
      return { blob: file, type: file.type || 'image/jpeg' };
    }

    ctx.drawImage(img, 0, 0, targetWidth, targetHeight);

    const preferType = file.type === 'image/png' ? 'image/webp' : 'image/jpeg';
    const encode = (mime) =>
      new Promise((resolve) => {
        canvas.toBlob((blob) => resolve(blob), mime, quality);
      });

    let compressed = await encode(preferType);
    if (!compressed && preferType !== 'image/jpeg') {
      compressed = await encode('image/jpeg');
    }

    if (compressed && compressed.size < file.size) {
      return { blob: compressed, type: compressed.type || preferType };
    }
    return { blob: file, type: file.type || 'image/jpeg' };
  } catch {
    // Fallback auf Original, falls Browser das Format nicht per Canvas dekodieren kann
    return { blob: file, type: file.type || 'image/jpeg' };
  } finally {
    URL.revokeObjectURL(objectUrl);
  }
}

/**
 * Öffnet eine Vollbild-Lightbox für ein Foto/Bild (mit sauberer Object-URL-Freigabe).
 * @param {{ blob: Blob, title?: string, subtitle?: string }} config
 */
export function openImageLightbox({ blob, title = 'Bildvorschau', subtitle = '' }) {
  if (!(blob instanceof Blob)) return;
  const root = document.getElementById('modal-root');
  if (!root) return;

  const objectUrl = URL.createObjectURL(blob);
  const previouslyFocused = document.activeElement;

  const backdrop = document.createElement('div');
  backdrop.className = 'modal-backdrop';
  backdrop.innerHTML = `
    <div class="modal-dialog modal-dialog--lightbox" role="dialog" aria-modal="true" aria-labelledby="lightbox-title">
      <div class="preview-modal__header">
        <div class="preview-modal__meta">
          <h2 id="lightbox-title" class="modal-dialog__title">${escapeHtml(title)}</h2>
          ${subtitle ? `<p class="preview-modal__subtitle">${escapeHtml(subtitle)}</p>` : ''}
        </div>
        <button type="button" class="btn btn--ghost btn--sm" data-preview-close aria-label="Schließen">
          Schließen
        </button>
      </div>
      <div class="lightbox__stage">
        <img src="${objectUrl}" alt="${escapeHtml(title)}" class="lightbox__image">
      </div>
    </div>
  `;

  root.innerHTML = '';
  root.appendChild(backdrop);

  requestAnimationFrame(() => {
    backdrop.classList.add('is-visible');
    const closeBtn = backdrop.querySelector('[data-preview-close]');
    if (closeBtn) closeBtn.focus({ preventScroll: true });
  });

  const close = () => {
    document.removeEventListener('keydown', onKeyDown);
    backdrop.classList.remove('is-visible');
    window.setTimeout(() => {
      URL.revokeObjectURL(objectUrl);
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

  document.addEventListener('keydown', onKeyDown);
  backdrop.addEventListener('click', (event) => {
    if (event.target === backdrop || event.target.closest('[data-preview-close]')) {
      close();
    }
  });
}

/**
 * Öffnet ein Vorschau-Modal für Bilder, PDFs und Textdateien aus Unterrichtsunterlagen.
 * @param {object} fileRecord
 */
export async function openFilePreviewModal(fileRecord) {
  const root = document.getElementById('modal-root');
  if (!root) return;

  const fileName = fileRecord.fileName || fileRecord.title || 'Datei';
  const info = classifyFile(fileName, fileRecord.mimeType);
  const blob = fileRecord.blob;

  if (!(blob instanceof Blob)) {
    showToast('Für diese Datei liegt kein lokaler Inhalt vor.', { tone: 'warning' });
    return;
  }

  let objectUrl = null;
  let textContent = '';
  let bodyHtml = '';

  if (info.previewType === 'image') {
    objectUrl = URL.createObjectURL(blob);
    bodyHtml = `
      <div class="lightbox__stage">
        <img src="${objectUrl}" alt="${escapeHtml(fileName)}" class="lightbox__image">
      </div>
    `;
  } else if (info.previewType === 'pdf') {
    objectUrl = URL.createObjectURL(blob);
    bodyHtml = `
      <div class="preview-modal__pdf-wrap">
        <iframe
          src="${objectUrl}"
          title="${escapeHtml(fileName)}"
          class="preview-modal__pdf-frame"
        ></iframe>
      </div>
    `;
  } else if (info.previewType === 'text') {
    try {
      textContent = await blob.text();
    } catch {
      textContent = 'Textdatei konnte nicht gelesen werden.';
    }
    bodyHtml = `
      <pre class="preview-modal__text">${escapeHtml(textContent)}</pre>
    `;
  } else {
    downloadBlobFile(blob, fileName);
    return;
  }

  const sizeLabel = formatFileSizeDE(fileRecord.fileSize ?? blob.size);
  const largeTag = isLargeDriveFile(fileRecord.fileSize ?? blob.size)
    ? ' · > 25 MB (On-Demand Drive)'
    : ' · Lokal gespeichert';

  const previouslyFocused = document.activeElement;
  const backdrop = document.createElement('div');
  backdrop.className = 'modal-backdrop';
  backdrop.innerHTML = `
    <div class="modal-dialog modal-dialog--preview" role="dialog" aria-modal="true" aria-labelledby="file-preview-title">
      <div class="preview-modal__header">
        <div class="preview-modal__meta">
          <h2 id="file-preview-title" class="modal-dialog__title">${escapeHtml(fileName)}</h2>
          <p class="preview-modal__subtitle">${escapeHtml(info.kindLabel)} · ${escapeHtml(sizeLabel)}${escapeHtml(largeTag)}</p>
        </div>
        <div class="preview-modal__actions">
          ${
            info.previewType === 'text'
              ? `<button type="button" class="btn btn--secondary btn--sm" data-preview-copy>${ICONS.copy}<span>Kopieren</span></button>`
              : ''
          }
          ${
            info.previewType === 'pdf' && objectUrl
              ? `<a href="${objectUrl}" target="_blank" rel="noopener" class="btn btn--secondary btn--sm">In Tab öffnen</a>`
              : ''
          }
          <button type="button" class="btn btn--primary btn--sm" data-preview-download>
            ${ICONS.download}
            <span>Herunterladen</span>
          </button>
          <button type="button" class="btn btn--ghost btn--sm" data-preview-close>Schließen</button>
        </div>
      </div>
      <div class="preview-modal__body">
        ${bodyHtml}
      </div>
    </div>
  `;

  root.innerHTML = '';
  root.appendChild(backdrop);

  requestAnimationFrame(() => {
    backdrop.classList.add('is-visible');
    const closeBtn = backdrop.querySelector('[data-preview-close]');
    if (closeBtn) closeBtn.focus({ preventScroll: true });
  });

  const close = () => {
    document.removeEventListener('keydown', onKeyDown);
    backdrop.classList.remove('is-visible');
    window.setTimeout(() => {
      if (objectUrl) URL.revokeObjectURL(objectUrl);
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

  document.addEventListener('keydown', onKeyDown);

  backdrop.addEventListener('click', async (event) => {
    if (event.target === backdrop || event.target.closest('[data-preview-close]')) {
      close();
      return;
    }
    if (event.target.closest('[data-preview-download]')) {
      downloadBlobFile(blob, fileName);
      return;
    }
    if (event.target.closest('[data-preview-copy]')) {
      try {
        await copyTextToClipboard(textContent);
        showToast('Dateiinhalt in die Zwischenablage kopiert.', { tone: 'success' });
      } catch {
        showToast('Kopieren fehlgeschlagen.', { tone: 'danger' });
      }
    }
  });
}
