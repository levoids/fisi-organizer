/**
 * Papierkorb-Ansicht (voll funktionsfähig):
 * - Zeigt alle gelöschten Einträge aus sämtlichen Fachbereichen
 * - Filterung nach Bereich
 * - Einzelne Einträge wiederherstellen
 * - Einzelne Einträge endgültig löschen
 * - „Papierkorb sofort leeren“
 * - Verbleibende Tage bis zur automatischen Löschung nach 14 Tagen
 */

import {
  CONTENT_STORES,
  STORE_META,
  emptyTrash,
  getAllDeletedItems,
  hardDeleteRecord,
  restoreRecord
} from '../db.js';
import {
  TRASH_RETENTION_DAYS,
  formatDateTimeDE,
  getRemainingTrashDays,
  pluralizeDE
} from '../date-utils.js';
import { ICONS, escapeHtml, preserveScrollDuring, showConfirmDialog, showToast } from '../ui.js';

let activeFilter = 'all';

/**
 * Rendert den Papierkorb vollständig aus IndexedDB.
 * @param {HTMLElement} container
 */
export async function renderTrashView(container) {
  const allDeleted = await getAllDeletedItems();

  // Falls der aktuelle Filter keine Treffer mehr hat, sauber auf „all“ zurücksetzen
  if (activeFilter !== 'all' && !allDeleted.some((item) => item.storeName === activeFilter)) {
    activeFilter = 'all';
  }

  const countByStore = Object.fromEntries(CONTENT_STORES.map((s) => [s, 0]));
  for (const item of allDeleted) {
    if (Object.prototype.hasOwnProperty.call(countByStore, item.storeName)) {
      countByStore[item.storeName] += 1;
    }
  }

  const visibleItems =
    activeFilter === 'all'
      ? allDeleted
      : allDeleted.filter((item) => item.storeName === activeFilter);

  const filterChipsHtml =
    allDeleted.length > 0
      ? `
        <div class="filter-bar" role="tablist" aria-label="Papierkorb nach Bereich filtern">
          <button type="button" class="filter-chip ${activeFilter === 'all' ? 'is-active' : ''}" data-filter="all">
            <span>Alle</span>
            <span class="filter-chip__count">${allDeleted.length}</span>
          </button>
          ${CONTENT_STORES.map((storeName) => {
            const count = countByStore[storeName];
            const label = STORE_META[storeName].label;
            return `
              <button type="button" class="filter-chip ${activeFilter === storeName ? 'is-active' : ''}" data-filter="${storeName}" ${count === 0 ? 'disabled' : ''}>
                <span>${escapeHtml(label)}</span>
                <span class="filter-chip__count">${count}</span>
              </button>
            `;
          }).join('')}
        </div>
      `
      : '';

  const listHtml =
    visibleItems.length === 0
      ? `
        <div class="empty-state">
          <span class="empty-state__icon">${ICONS.papierkorb}</span>
          <h2 class="empty-state__title">Der Papierkorb ist leer</h2>
          <p class="empty-state__desc">
            Gelöschte Einträge aus Berichtsheft, Unterlagen, Hausaufgaben, Anleitungen, Geteilte Dateien und Glossar erscheinen hier
            und können innerhalb von ${TRASH_RETENTION_DAYS} Tagen jederzeit wiederhergestellt werden.
          </p>
        </div>
      `
      : `
        <div class="trash-list" role="list">
          ${visibleItems
            .map(({ storeName, record }) => {
              const meta = STORE_META[storeName];
              const title = meta.getTitle(record);
              const subtitle = meta.getSubtitle(record);
              const remainingDays = getRemainingTrashDays(record.deletedAt, TRASH_RETENTION_DAYS);
              const remainingText =
                remainingDays <= 0
                  ? 'Wird beim nächsten Start entfernt'
                  : `Noch ${pluralizeDE(remainingDays, 'Tag', 'Tage')}`;

              return `
                <article class="trash-item" role="listitem" data-store="${storeName}" data-id="${escapeHtml(record.id)}">
                  <div class="trash-item__info">
                    <div class="trash-item__badges">
                      <span class="area-badge">${escapeHtml(meta.label)}</span>
                      <span class="expiry-badge ${remainingDays <= 3 ? 'expiry-badge--soon' : ''}">
                        ${escapeHtml(remainingText)}
                      </span>
                    </div>
                    <h2 class="trash-item__title">${escapeHtml(title)}</h2>
                    <p class="trash-item__meta">
                      ${escapeHtml(subtitle)} · Gelöscht am ${escapeHtml(formatDateTimeDE(record.deletedAt))}
                    </p>
                  </div>
                  <div class="trash-item__actions">
                    <button type="button" class="btn btn--primary btn--sm" data-trash-action="restore" data-store="${storeName}" data-id="${escapeHtml(record.id)}">
                      ${ICONS.restore}
                      <span>Wiederherstellen</span>
                    </button>
                    <button type="button" class="btn btn--danger btn--sm" data-trash-action="delete" data-store="${storeName}" data-id="${escapeHtml(record.id)}">
                      Endgültig löschen
                    </button>
                  </div>
                </article>
              `;
            })
            .join('')}
        </div>
      `;

  container.innerHTML = `
    <section class="view-header">
      <div>
        <p class="view-header__eyebrow">Wiederherstellung</p>
        <h1 class="view-header__title">Papierkorb</h1>
        <p class="view-header__subtitle">
          ${
            allDeleted.length > 0
              ? `${pluralizeDE(allDeleted.length, 'gelöschter Eintrag', 'gelöschte Einträge')} aus allen Bereichen.`
              : 'Alle gelöschten Elemente aus sämtlichen Bereichen an einem Ort.'
          }
        </p>
      </div>
      ${
        allDeleted.length > 0
          ? `
            <button type="button" class="btn btn--danger" id="btn-empty-trash">
              ${ICONS.papierkorb}
              <span>Papierkorb sofort leeren</span>
            </button>
          `
          : ''
      }
    </section>

    <div class="info-note">
      <span class="info-note__dot" aria-hidden="true"></span>
      <span>
        Einträge im Papierkorb werden beim App-Start automatisch endgültig gelöscht, sobald sie älter als ${TRASH_RETENTION_DAYS} Tage sind.
      </span>
    </div>

    ${filterChipsHtml}
    ${listHtml}
  `;

  const reloadTrash = () => preserveScrollDuring(container, () => renderTrashView(container));

  // Filter-Events
  container.querySelectorAll('[data-filter]').forEach((btn) => {
    btn.addEventListener('click', () => {
      activeFilter = btn.dataset.filter || 'all';
      reloadTrash();
    });
  });

  // Einzelaktionen: Wiederherstellen / Endgültig löschen
  container.querySelectorAll('[data-trash-action]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const action = btn.dataset.trashAction;
      const storeName = btn.dataset.store;
      const id = btn.dataset.id;
      if (!storeName || !id) return;

      if (action === 'restore') {
        try {
          await restoreRecord(storeName, id);
          showToast(`Eintrag in „${STORE_META[storeName].label}“ wiederhergestellt.`, {
            tone: 'success'
          });
          await reloadTrash();
        } catch (err) {
          console.error('[Papierkorb] Wiederherstellen fehlgeschlagen:', err);
          showToast('Eintrag konnte nicht wiederhergestellt werden.', { tone: 'danger' });
        }
        return;
      }

      if (action === 'delete') {
        const confirmed = await showConfirmDialog({
          title: 'Eintrag endgültig löschen?',
          message:
            'Dieser Datensatz wird unwiderruflich aus der lokalen Datenbank entfernt und kann nicht wiederhergestellt werden.',
          confirmText: 'Endgültig löschen',
          cancelText: 'Abbrechen',
          destructive: true
        });
        if (!confirmed) return;

        try {
          await hardDeleteRecord(storeName, id);
          showToast('Eintrag endgültig gelöscht.', { tone: 'info' });
          await reloadTrash();
        } catch (err) {
          console.error('[Papierkorb] Endgültiges Löschen fehlgeschlagen:', err);
          showToast('Eintrag konnte nicht gelöscht werden.', { tone: 'danger' });
        }
      }
    });
  });

  // Papierkorb sofort leeren
  const emptyBtn = container.querySelector('#btn-empty-trash');
  if (emptyBtn) {
    emptyBtn.addEventListener('click', async () => {
      const confirmed = await showConfirmDialog({
        title: 'Papierkorb sofort leeren?',
        message: `Alle ${pluralizeDE(allDeleted.length, 'Eintrag', 'Einträge')} im Papierkorb werden unwiderruflich gelöscht.`,
        confirmText: 'Sofort leeren',
        cancelText: 'Abbrechen',
        destructive: true
      });
      if (!confirmed) return;

      try {
        const removedCount = await emptyTrash();
        showToast(
          `Papierkorb geleert (${pluralizeDE(removedCount, 'Eintrag', 'Einträge')} entfernt).`,
          { tone: 'success' }
        );
        await reloadTrash();
      } catch (err) {
        console.error('[Papierkorb] Leeren fehlgeschlagen:', err);
        showToast('Der Papierkorb konnte nicht geleert werden.', { tone: 'danger' });
      }
    });
  }
}
