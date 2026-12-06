/**
 * Einstellungen (kompakt & schlicht):
 * - Google Drive & Google Kalender (Verbinden, Sync, Kalenderwahl, einklappbare erweiterte Einrichtung)
 * - Lernfunktionen (Glossar Abfrage-Modus)
 * - Lokales Backup (Export / Import) & kompakter Speicherstatus
 */

import {
  STORES,
  exportBackup,
  getDashboardSummary,
  getSetting,
  importBackup,
  setSetting,
  validateBackup
} from '../db.js';
import {
  formatBackupDateSlug,
  formatDateTimeDE,
  formatTimeDE,
  getISOWeekInfo,
  pluralizeDE
} from '../date-utils.js';
import {
  connectGoogleDrive,
  disconnectGoogleDrive,
  getDriveState,
  saveGoogleClientId,
  selectGoogleCalendar,
  subscribeDriveStatus,
  syncGoogleCalendar,
  syncWithGoogleDrive,
  testAndActivateTokenWorker
} from '../google-drive.js';
import { ICONS, escapeHtml, preserveScrollDuring, showConfirmDialog, showToast } from '../ui.js';

/**
 * Formatiert den aktuellen Google-Drive-Status für die Statusanzeige.
 * @param {ReturnType<typeof getDriveState>} driveState
 * @returns {{ label: string, shortLabel: string, tone: 'muted' | 'accent' | 'success' | 'warning' | 'danger', pulsing: boolean }}
 */
export function formatDriveStatusBadge(driveState) {
  switch (driveState.status) {
    case 'connecting':
      return {
        label: 'Verbinde…',
        shortLabel: 'Verbinde…',
        tone: 'accent',
        pulsing: true
      };
    case 'syncing':
      return {
        label: 'Synchronisiert…',
        shortLabel: 'Sync…',
        tone: 'accent',
        pulsing: true
      };
    case 'synced': {
      const hhmm = driveState.lastSyncAt ? formatTimeDE(driveState.lastSyncAt).slice(0, 5) : '';
      const timeText = hhmm ? ` um ${hhmm} Uhr` : '';
      return {
        label: `Synchronisiert${timeText}`,
        shortLabel: hhmm ? `${hhmm} Uhr` : 'Synchronisiert',
        tone: 'success',
        pulsing: false
      };
    }
    case 'connected':
      return {
        label: 'Verbunden',
        shortLabel: 'Verbunden',
        tone: 'success',
        pulsing: false
      };
    case 'offline':
      return {
        label: 'Offline',
        shortLabel: 'Offline',
        tone: 'warning',
        pulsing: false
      };
    case 'auth-required':
      return {
        label: 'Erneut verbinden',
        shortLabel: 'synchronisieren',
        tone: 'warning',
        pulsing: false
      };
    case 'error':
      return {
        label: 'Fehler',
        shortLabel: 'Fehler',
        tone: 'danger',
        pulsing: false
      };
    default:
      return {
        label: 'Nicht verbunden',
        shortLabel: 'Offline bereit',
        tone: 'muted',
        pulsing: false
      };
  }
}

/**
 * Rendert die kompakte Einstellungsansicht.
 * @param {HTMLElement} container
 * @param {{ registerCleanup?: (fn: () => void) => void }} [context]
 */
export async function renderSettingsView(container, context = {}) {
  const weekInfo = getISOWeekInfo();
  const [quizModeEnabled, summary] = await Promise.all([
    getSetting('quizModeEnabled', false),
    getDashboardSummary(weekInfo.weekKey)
  ]);

  const swSupported = 'serviceWorker' in navigator;
  const swActive = swSupported && Boolean(navigator.serviceWorker.controller);

  container.innerHTML = `
    <section class="view-header">
      <div>
        <p class="view-header__eyebrow">System</p>
        <h1 class="view-header__title">Einstellungen</h1>
        <p class="view-header__subtitle">Google-Sync, Glossar-Optionen und Datensicherung.</p>
      </div>
    </section>

    <section class="card settings-card" aria-labelledby="settings-drive-title">
      <div class="drive-card__header">
        <div>
          <h2 id="settings-drive-title" class="card__title">Google Drive &amp; Kalender</h2>
          <p class="card__desc" id="drive-compact-meta">Nicht verbunden</p>
        </div>
        <span class="drive-status-pill" id="drive-status-pill">
          <span class="drive-status-pill__dot" aria-hidden="true"></span>
          <span id="drive-status-label">Nicht verbunden</span>
        </span>
      </div>

      <div class="drive-config">
        <div class="drive-actions" id="drive-actions-bar">
          <button type="button" class="btn btn--primary btn--sm" id="btn-drive-connect">
            ${ICONS.cloud}
            <span>Mit Google verbinden</span>
          </button>
          <button type="button" class="btn btn--primary btn--sm" id="btn-drive-sync-now" hidden>
            ${ICONS.refresh}
            <span>Jetzt synchronisieren</span>
          </button>
          <button type="button" class="btn btn--danger btn--sm" id="btn-drive-disconnect" hidden>
            Trennen
          </button>
        </div>

        <div class="drive-error-box" id="drive-error-box" hidden role="alert"></div>

        <div class="form-field" id="google-calendar-picker-wrap">
          <label class="form-label" for="select-google-calendar">Google Kalender</label>
          <div class="drive-client-row">
            <select id="select-google-calendar" class="form-control form-control--sm" disabled>
              <option value="primary">Hauptkalender</option>
            </select>
            <button type="button" class="btn btn--secondary btn--sm" id="btn-refresh-calendar" hidden>
              ${ICONS.refresh}
              <span>Laden</span>
            </button>
          </div>
        </div>

        <details class="settings-advanced">
          <summary class="settings-advanced__summary">
            <span>Erweitert (Client-ID &amp; Cloudflare Worker)</span>
            <span class="drive-worker-badge" id="drive-worker-badge">Optional</span>
          </summary>
          <div class="settings-advanced__body">
            <div class="form-field">
              <label class="form-label" for="input-google-client-id">Google OAuth Client-ID</label>
              <div class="drive-client-row">
                <input
                  type="text"
                  id="input-google-client-id"
                  class="form-control form-control--sm"
                  autocomplete="off"
                  spellcheck="false"
                >
                <button type="button" class="btn btn--secondary btn--sm" id="btn-save-client-id">
                  Speichern
                </button>
              </div>
            </div>

            <div class="drive-worker-fields">
              <div class="form-field">
                <label class="form-label" for="input-drive-worker-url">Cloudflare Worker-URL</label>
                <input
                  type="url"
                  id="input-drive-worker-url"
                  class="form-control form-control--sm"
                  autocomplete="off"
                  spellcheck="false"
                >
              </div>
              <div class="form-field">
                <label class="form-label" for="input-drive-worker-secret">Zugangsschlüssel</label>
                <input
                  type="password"
                  id="input-drive-worker-secret"
                  class="form-control form-control--sm"
                  autocomplete="off"
                  spellcheck="false"
                >
              </div>
              <button type="button" class="btn btn--secondary btn--sm" id="btn-save-drive-worker">
                Speichern &amp; testen
              </button>
            </div>
          </div>
        </details>
      </div>
    </section>

    <section class="card settings-card" aria-labelledby="settings-general-title">
      <h2 id="settings-general-title" class="card__title" style="margin-bottom: 0.75rem;">Allgemein &amp; Backup</h2>

      <div class="settings-compact-list">
        <div class="settings-row">
          <div class="settings-row__text">
            <label class="settings-row__label" for="toggle-quiz-mode">Abfrage-Modus im Glossar</label>
            <p class="settings-row__hint">Aktiviert Karteikarten zum Üben von Fremdwörtern.</p>
          </div>
          <label class="switch" aria-label="Abfrage-Modus im Glossar aktivieren">
            <input
              type="checkbox"
              id="toggle-quiz-mode"
              class="switch__input"
              ${quizModeEnabled ? 'checked' : ''}
            >
            <span class="switch__track" aria-hidden="true">
              <span class="switch__thumb"></span>
            </span>
          </label>
        </div>

        <div class="settings-row">
          <div class="settings-row__text">
            <span class="settings-row__label">Lokales Backup</span>
            <p class="settings-row__hint">Alle Daten als JSON-Datei sichern oder wiederherstellen.</p>
          </div>
          <div class="settings-backup-btns">
            <button type="button" class="btn btn--secondary btn--sm" id="btn-export-backup">
              ${ICONS.download}
              <span>Export</span>
            </button>
            <button type="button" class="btn btn--secondary btn--sm" id="btn-import-backup">
              ${ICONS.upload}
              <span>Import</span>
            </button>
            <input
              type="file"
              id="input-import-backup"
              accept="application/json,.json"
              class="sr-only-input"
              aria-label="Backup-Datei auswählen"
            >
          </div>
        </div>

        <div class="settings-storage-line">
          <span>
            <strong>${summary.totalActive}</strong> Einträge lokal
            (${summary.counts.berichtsheft} Berichtsheft · ${summary.counts.unterlagen} Unterlagen · ${summary.counts.hausaufgaben} Hausaufgaben · ${summary.counts.anleitungen} Anleitungen · ${summary.counts.excel} Geteilte Dateien · ${summary.counts.fremdwoerter} Glossar)
          </span>
          <span>Offline: ${swActive ? 'Aktiv' : swSupported ? 'Bereit' : 'Standard'}</span>
        </div>
      </div>
    </section>
  `;

  // Google Drive UI synchron mit aktuellem Status halten
  const clientIdInput = container.querySelector('#input-google-client-id');
  const saveClientIdBtn = container.querySelector('#btn-save-client-id');
  const connectBtn = container.querySelector('#btn-drive-connect');
  const syncNowBtn = container.querySelector('#btn-drive-sync-now');
  const disconnectBtn = container.querySelector('#btn-drive-disconnect');
  const statusPill = container.querySelector('#drive-status-pill');
  const statusLabel = container.querySelector('#drive-status-label');
  const errorBox = container.querySelector('#drive-error-box');
  const compactMetaEl = container.querySelector('#drive-compact-meta');
  const calSelect = container.querySelector('#select-google-calendar');
  const calRefreshBtn = container.querySelector('#btn-refresh-calendar');
  const workerUrlInput = container.querySelector('#input-drive-worker-url');
  const workerSecretInput = container.querySelector('#input-drive-worker-secret');
  const saveWorkerBtn = container.querySelector('#btn-save-drive-worker');
  const workerBadgeEl = container.querySelector('#drive-worker-badge');

  const renderDriveStateUI = (driveState) => {
    if (clientIdInput && document.activeElement !== clientIdInput) {
      clientIdInput.value = driveState.clientId || '';
    }
    if (workerUrlInput && document.activeElement !== workerUrlInput) {
      workerUrlInput.value = driveState.tokenWorkerUrl || '';
    }
    if (workerSecretInput && document.activeElement !== workerSecretInput) {
      workerSecretInput.value = driveState.tokenWorkerSecret || '';
    }
    if (workerBadgeEl) {
      const workerActive = Boolean(driveState.tokenWorkerUrl && driveState.tokenWorkerSecret);
      workerBadgeEl.textContent = workerActive ? 'Worker aktiv' : 'Optional';
      workerBadgeEl.className = `drive-worker-badge ${workerActive ? 'drive-worker-badge--active' : ''}`;
    }

    const badge = formatDriveStatusBadge(driveState);
    if (statusPill) {
      statusPill.className = `drive-status-pill drive-status-pill--${badge.tone}${badge.pulsing ? ' is-pulsing' : ''}`;
    }
    if (statusLabel) {
      statusLabel.textContent = badge.label;
    }

    if (compactMetaEl) {
      if (driveState.connected) {
        const parts = [driveState.userEmail || 'Verbunden'];
        if (driveState.lastSyncAt) parts.push(`Sync: ${formatDateTimeDE(driveState.lastSyncAt)}`);
        compactMetaEl.textContent = parts.join(' · ');
      } else {
        compactMetaEl.textContent = 'Automatischer Sync aller Bereiche & Google Kalender.';
      }
    }

    const showConnect = !driveState.connected || driveState.status === 'auth-required';
    const isBusy = driveState.status === 'connecting' || driveState.status === 'syncing';

    if (connectBtn) {
      connectBtn.hidden = !showConnect;
      connectBtn.disabled = isBusy;
      const span = connectBtn.querySelector('span');
      if (span) {
        span.textContent =
          driveState.status === 'auth-required' ? 'Erneut verbinden' : 'Mit Google verbinden';
      }
    }

    if (syncNowBtn) {
      syncNowBtn.hidden = !driveState.connected || driveState.status === 'auth-required';
      syncNowBtn.disabled = isBusy || !navigator.onLine;
    }

    if (disconnectBtn) {
      disconnectBtn.hidden = !driveState.connected;
      disconnectBtn.disabled = isBusy;
    }

    const combinedError = driveState.errorMessage || driveState.calendarError;
    if (errorBox) {
      if (combinedError) {
        errorBox.hidden = false;
        errorBox.textContent = combinedError;
      } else {
        errorBox.hidden = true;
        errorBox.textContent = '';
      }
    }

    if (calSelect) {
      calSelect.disabled = !driveState.connected || isBusy;
      const calList = Array.isArray(driveState.calendars) ? driveState.calendars : [];
      if (driveState.connected && calList.length > 0) {
        calSelect.innerHTML = calList
          .map(
            (cal) => `
              <option value="${escapeHtml(cal.id)}" ${cal.id === driveState.calendarId ? 'selected' : ''}>
                ${escapeHtml(cal.summary)}
              </option>
            `
          )
          .join('');
      } else {
        calSelect.innerHTML = `<option value="primary">${
          driveState.connected ? escapeHtml(driveState.calendarName || 'Hauptkalender') : 'Hauptkalender'
        }</option>`;
      }
    }

    if (calRefreshBtn) {
      calRefreshBtn.hidden = !driveState.connected;
      calRefreshBtn.disabled = isBusy || !navigator.onLine;
    }
  };

  renderDriveStateUI(getDriveState());
  const unsubscribeDrive = subscribeDriveStatus(renderDriveStateUI);
  if (context.registerCleanup) {
    context.registerCleanup(unsubscribeDrive);
  }

  // Client-ID speichern
  const persistClientId = async (silent = false) => {
    if (!clientIdInput) return '';
    const saved = await saveGoogleClientId(clientIdInput.value);
    if (!silent) {
      showToast(saved ? 'Client-ID gespeichert.' : 'Client-ID entfernt.', { tone: 'success' });
    }
    return saved;
  };

  if (saveClientIdBtn) {
    saveClientIdBtn.addEventListener('click', () => persistClientId(false));
  }

  if (clientIdInput) {
    clientIdInput.addEventListener('blur', () => {
      if (clientIdInput.value.trim() !== getDriveState().clientId) {
        persistClientId(true);
      }
    });
  }

  // Cloudflare Worker speichern & testen
  if (saveWorkerBtn && workerUrlInput && workerSecretInput) {
    saveWorkerBtn.addEventListener('click', async () => {
      saveWorkerBtn.disabled = true;
      const origText = saveWorkerBtn.textContent;
      saveWorkerBtn.textContent = 'Prüfe…';
      try {
        const res = await testAndActivateTokenWorker({
          url: workerUrlInput.value,
          secret: workerSecretInput.value
        });
        if (res.cleared) {
          showToast('Cloudflare Worker entfernt.', { tone: 'info' });
        } else {
          showToast('Cloudflare Worker aktiv – Google bleibt ohne Popup verbunden.', {
            tone: 'success',
            duration: 5000
          });
        }
      } catch (err) {
        showToast(err?.message || 'Cloudflare Worker konnte nicht erreicht werden.', {
          tone: 'danger',
          duration: 6000
        });
      } finally {
        saveWorkerBtn.disabled = false;
        saveWorkerBtn.textContent = origText;
      }
    });
  }

  // Mit Google Drive verbinden
  if (connectBtn) {
    connectBtn.addEventListener('click', async () => {
      const clientId = await persistClientId(true);
      if (!clientId) {
        showToast('Bitte zuerst eine gültige Google OAuth Client-ID eintragen.', { tone: 'warning' });
        return;
      }
      try {
        await connectGoogleDrive(clientId);
        showToast('Mit Google Drive verbunden & synchronisiert.', { tone: 'success' });
      } catch (err) {
        showToast(err?.message || 'Google-Drive-Verbindung fehlgeschlagen.', {
          tone: 'danger',
          duration: 5000
        });
      }
    });
  }

  // Manueller Sofort-Sync
  if (syncNowBtn) {
    syncNowBtn.addEventListener('click', async () => {
      const result = await syncWithGoogleDrive({ interactive: true });
      if (result.ok) {
        showToast('Google Drive synchronisiert.', { tone: 'success' });
      } else if (result.reason === 'offline') {
        showToast('Du bist aktuell offline.', { tone: 'warning' });
      }
    });
  }

  // Google Kalender auswählen & Termine laden
  if (calSelect) {
    calSelect.addEventListener('change', async () => {
      const res = await selectGoogleCalendar(calSelect.value);
      if (res?.ok) {
        showToast('Google Kalender aktualisiert.', { tone: 'success' });
      } else if (res?.error) {
        showToast(res.error, { tone: 'danger', duration: 5000 });
      }
    });
  }

  if (calRefreshBtn) {
    calRefreshBtn.addEventListener('click', async () => {
      const res = await syncGoogleCalendar({ interactive: true });
      if (res.ok) {
        showToast(`${pluralizeDE(res.events?.length || 0, 'Termin', 'Termine')} geladen.`, {
          tone: 'success'
        });
      } else if (res.error) {
        showToast(res.error, { tone: 'danger', duration: 5000 });
      }
    });
  }

  // Google Drive trennen
  if (disconnectBtn) {
    disconnectBtn.addEventListener('click', async () => {
      const confirmed = await showConfirmDialog({
        title: 'Google Drive trennen?',
        message: 'Lokale Daten bleiben erhalten. Der automatische Sync wird beendet.',
        confirmText: 'Trennen',
        cancelText: 'Abbrechen',
        destructive: true
      });
      if (!confirmed) return;

      await disconnectGoogleDrive();
      showToast('Google Drive getrennt.', { tone: 'info' });
    });
  }

  // Schalter Abfrage-Modus
  const quizToggle = container.querySelector('#toggle-quiz-mode');
  if (quizToggle) {
    quizToggle.addEventListener('change', async () => {
      const enabled = Boolean(quizToggle.checked);
      await setSetting('quizModeEnabled', enabled);
      showToast(enabled ? 'Abfrage-Modus aktiviert.' : 'Abfrage-Modus deaktiviert.', {
        tone: 'success'
      });
    });
  }

  // Backup exportieren
  const exportBtn = container.querySelector('#btn-export-backup');
  if (exportBtn) {
    exportBtn.addEventListener('click', async () => {
      exportBtn.disabled = true;
      try {
        const backupData = await exportBackup();
        const jsonString = JSON.stringify(backupData, null, 2);
        const blob = new Blob([jsonString], { type: 'application/json;charset=utf-8' });
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = `fisi-organizer-backup-${formatBackupDateSlug()}.json`;
        document.body.appendChild(a);
        a.click();
        a.remove();
        window.setTimeout(() => URL.revokeObjectURL(url), 1000);
        showToast('Backup heruntergeladen.', { tone: 'success' });
      } catch (err) {
        console.error('[Backup] Export fehlgeschlagen:', err);
        showToast('Backup konnte nicht erstellt werden.', { tone: 'danger' });
      } finally {
        exportBtn.disabled = false;
      }
    });
  }

  // Backup importieren
  const importBtn = container.querySelector('#btn-import-backup');
  const importInput = container.querySelector('#input-import-backup');

  if (importBtn && importInput) {
    importBtn.addEventListener('click', () => {
      importInput.value = '';
      importInput.click();
    });

    importInput.addEventListener('change', async () => {
      const file = importInput.files && importInput.files[0];
      if (!file) return;

      let parsed;
      try {
        const text = await file.text();
        parsed = JSON.parse(text);
      } catch {
        showToast('Die ausgewählte Datei ist kein gültiges JSON-Backup.', {
          tone: 'danger',
          duration: 4500
        });
        return;
      }

      const validation = validateBackup(parsed);
      if (!validation.valid) {
        showToast(validation.error || 'Ungültige Backup-Datei.', {
          tone: 'danger',
          duration: 4500
        });
        return;
      }

      const backupSummary = validation.summary;
      const detailsHtml = `
        <strong>Backup vom ${escapeHtml(formatDateTimeDE(backupSummary.exportedAt))}</strong>
        <ul>
          <li>Berichtsheft: ${backupSummary.counts[STORES.BERICHTSHEFT].active} aktiv</li>
          <li>Unterlagen: ${backupSummary.counts[STORES.UNTERLAGEN].active} aktiv</li>
          <li>Hausaufgaben: ${backupSummary.counts[STORES.HAUSAUFGABEN]?.active ?? 0} aktiv</li>
          <li>Anleitungen: ${backupSummary.counts[STORES.ANLEITUNGEN]?.active ?? 0} aktiv</li>
          <li>Geteilte Dateien: ${backupSummary.counts[STORES.EXCEL].active} aktiv</li>
          <li>Glossar: ${backupSummary.counts[STORES.FREMDWOERTER].active} aktiv</li>
        </ul>
      `;

      const confirmed = await showConfirmDialog({
        title: 'Backup wiederherstellen?',
        message: 'Aktuelle lokale Daten werden durch den Inhalt der Backup-Datei ersetzt.',
        detailsHtml,
        confirmText: 'Wiederherstellen',
        cancelText: 'Abbrechen',
        destructive: false
      });

      if (!confirmed) return;

      try {
        const result = await importBackup(parsed);
        showToast(
          `Backup wiederhergestellt (${pluralizeDE(result.restoredTotal, 'Datensatz', 'Datensätze')}).`,
          { tone: 'success' }
        );
        unsubscribeDrive();
        await preserveScrollDuring(container, () => renderSettingsView(container, context));
      } catch (err) {
        console.error('[Backup] Import fehlgeschlagen:', err);
        showToast(`Wiederherstellung fehlgeschlagen: ${err.message}`, {
          tone: 'danger',
          duration: 5000
        });
      }
    });
  }
}
