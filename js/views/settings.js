/**
 * Einstellungen (Phase 1 + Phase 5):
 * - Google Drive Synchronisation (OAuth 2.0 Client-ID, Verbinden/Trennen, Live-Status, Scope drive.file,
 *   automatische wöchentliche Backups in FISI-Organizer/_Backups)
 * - Schalter „Abfrage-Modus bei Fremdwörtern aktivieren“ (standardmäßig AUS, in IndexedDB gespeichert)
 * - Manuelles lokales JSON-Backup herunterladen & wiederherstellen
 * - Lokaler Speicherstatus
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
  CALENDAR_EVENTS_SCOPE,
  CALENDAR_SCOPE,
  DRIVE_SCOPE,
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
import {
  fetchAvailableGeminiModels,
  loadGeminiConfig,
  saveGeminiConfig
} from '../gemini-api.js';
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
        label: 'Verbinde mit Google Drive…',
        shortLabel: 'Verbinde…',
        tone: 'accent',
        pulsing: true
      };
    case 'syncing':
      return {
        label: 'Synchronisiert gerade…',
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
        label: 'Erneut verbinden erforderlich',
        shortLabel: 'Synchronisieren',
        tone: 'warning',
        pulsing: false
      };
    case 'error':
      return {
        label: 'Fehler',
        shortLabel: 'Sync-Fehler',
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
 * Rendert die Einstellungsansicht.
 * @param {HTMLElement} container
 * @param {{ registerCleanup?: (fn: () => void) => void }} [context]
 */
export async function renderSettingsView(container, context = {}) {
  const weekInfo = getISOWeekInfo();
  const [quizModeEnabled, summary, geminiConfig] = await Promise.all([
    getSetting('quizModeEnabled', false),
    getDashboardSummary(weekInfo.weekKey),
    loadGeminiConfig()
  ]);

  const swSupported = 'serviceWorker' in navigator;
  const swActive = swSupported && Boolean(navigator.serviceWorker.controller);
  const currentOrigin = window.location.origin;

  container.innerHTML = `
    <section class="view-header">
      <div>
        <p class="view-header__eyebrow">Konfiguration &amp; Datensicherung</p>
        <h1 class="view-header__title">Einstellungen</h1>
        <p class="view-header__subtitle">
          Datenspeicherung, optionale Google-Drive-Synchronisation und Backups.
        </p>
      </div>
    </section>

    <section class="card" aria-labelledby="settings-drive-title">
      <div class="drive-card__header">
        <div>
          <h2 id="settings-drive-title" class="card__title">Google Drive &amp; Google Kalender</h2>
          <p class="card__desc">
            Synchronisiert automatisch <strong>alle Bereiche live</strong> (Berichtsheft, Unterlagen, Hausaufgaben,
            Anleitungen, Tabellen, Glossar, Schnellnotizen &amp; Urlaub) in <code>FISI-Organizer</code>,
            erstellt wöchentliche Komplett-Backups in <code>_Backups</code> und zeigt kommende Termine aus deinem
            <strong>Google Kalender</strong> ganz unten auf der Startseite an.
          </p>
        </div>
        <span class="drive-status-pill" id="drive-status-pill">
          <span class="drive-status-pill__dot" aria-hidden="true"></span>
          <span id="drive-status-label">Nicht verbunden</span>
        </span>
      </div>

      <div class="drive-config">
        <div class="form-field">
          <label class="form-label" for="input-google-client-id">Google OAuth Client-ID</label>
          <div class="drive-client-row">
            <input
              type="text"
              id="input-google-client-id"
              class="form-control"
              autocomplete="off"
              spellcheck="false"
            >
            <button type="button" class="btn btn--secondary btn--sm" id="btn-save-client-id">
              Speichern
            </button>
          </div>
          <p class="drive-hint">
            Trage hier deine OAuth-2.0-Client-ID (Typ <em>Webanwendung</em>) aus der Google Cloud Console ein
            (<strong>Google Drive API</strong> &amp; <strong>Google Calendar API</strong> aktivieren, autorisierte JavaScript-Quelle:
            <code>${escapeHtml(currentOrigin)}</code>, Scopes: <code>drive.file</code>, <code>calendar.readonly</code> &amp; <code>calendar.events</code>).
            Die Client-ID wird lokal auf deinem Gerät gespeichert.
          </p>
        </div>

        <div class="drive-actions" id="drive-actions-bar">
          <button type="button" class="btn btn--primary" id="btn-drive-connect">
            ${ICONS.cloud}
            <span>Mit Google verbinden</span>
          </button>
          <button type="button" class="btn btn--primary" id="btn-drive-sync-now" hidden>
            ${ICONS.refresh}
            <span>Jetzt synchronisieren</span>
          </button>
          <button type="button" class="btn btn--danger" id="btn-drive-disconnect" hidden>
            Trennen
          </button>
        </div>

        <div class="drive-error-box" id="drive-error-box" hidden role="alert"></div>

        <div class="form-field" id="google-calendar-picker-wrap">
          <label class="form-label" for="select-google-calendar">Google Kalender (Startseite)</label>
          <div class="drive-client-row">
            <select id="select-google-calendar" class="form-control" disabled>
              <option value="primary">Hauptkalender (nach Verbindung auswählbar)</option>
            </select>
            <button type="button" class="btn btn--secondary btn--sm" id="btn-refresh-calendar" hidden>
              ${ICONS.refresh}
              <span>Termine laden</span>
            </button>
          </div>
          <p class="drive-hint" id="google-calendar-hint">
            Nach der Verbindung kannst du hier deinen Hauptkalender oder z. B. einen eigenen Ausbildungs-Kalender auswählen.
          </p>
        </div>

        <div class="drive-worker-box">
          <div class="drive-worker-box__head">
            <span class="form-label" style="margin:0;">Dauerhafte Anmeldung ohne Google-Popup (Cloudflare Worker)</span>
            <span class="drive-worker-badge" id="drive-worker-badge">Optional</span>
          </div>
          <p class="drive-hint" style="margin:0;">
            Verbindet deinen privaten Cloudflare Worker, damit Google-Tokens dauerhaft lautlos im Hintergrund verlängert werden – ohne 60-Minuten-Popup auf PC &amp; Handy.
          </p>
          <div class="drive-worker-fields">
            <div class="form-field">
              <label class="form-label" for="input-drive-worker-url">Worker-URL</label>
              <input
                type="url"
                id="input-drive-worker-url"
                class="form-control"
                autocomplete="off"
                spellcheck="false"
              >
            </div>
            <div class="form-field">
              <label class="form-label" for="input-drive-worker-secret">Zugangsschlüssel (APP_SECRET)</label>
              <input
                type="password"
                id="input-drive-worker-secret"
                class="form-control"
                autocomplete="off"
                spellcheck="false"
              >
            </div>
            <button type="button" class="btn btn--secondary btn--sm" id="btn-save-drive-worker">
              Speichern &amp; testen
            </button>
          </div>
        </div>

        <div class="drive-meta-grid" id="drive-meta-grid">
          <div class="stat-box">
            <div class="stat-box__label">Konto</div>
            <div class="stat-box__value stat-box__value--sm" id="drive-meta-account">–</div>
          </div>
          <div class="stat-box">
            <div class="stat-box__label">Letzter Sync</div>
            <div class="stat-box__value stat-box__value--sm" id="drive-meta-sync">Noch nicht synchronisiert</div>
          </div>
          <div class="stat-box">
            <div class="stat-box__label">Wöchentliches Backup (4×)</div>
            <div class="stat-box__value stat-box__value--sm" id="drive-meta-backup">Automatisch alle 7 Tage</div>
          </div>
        </div>

        <p class="drive-structure-note">
          Drive-Ordnerstruktur: <code>FISI-Organizer/</code> (<code>berichtsheft.json</code>,
          <code>unterlagen.json</code>, <code>hausaufgaben.json</code>, <code>anleitungen.json</code>,
          <code>tabellen.json</code>, <code>glossar.json</code>, <code>einstellungen.json</code>),
          <code>Dateien/</code> (Dateien &amp; Anhänge, &le; 25 MB offline),
          <code>_Backups/</code> (letzte 4 wöchentliche Komplett-Backups) ·
          Scopes: <code>${escapeHtml(DRIVE_SCOPE)}</code>, <code>${escapeHtml(CALENDAR_SCOPE)}</code>, <code>${escapeHtml(CALENDAR_EVENTS_SCOPE)}</code>
        </p>
      </div>
    </section>

    <section class="card" aria-labelledby="settings-learning-title">
      <div class="card__header">
        <h2 id="settings-learning-title" class="card__title">Lernfunktionen</h2>
      </div>
      <div class="settings-row">
        <div class="settings-row__text">
          <label class="settings-row__label" for="toggle-quiz-mode">
            Abfrage-Modus im Glossar aktivieren
          </label>
          <p class="settings-row__hint">
            Schaltet den interaktiven Karteikarten-Abfrage-Modus im Bereich Glossar frei (standardmäßig deaktiviert).
          </p>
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
    </section>

    <section class="card" aria-labelledby="settings-backup-title">
      <div class="card__header">
        <h2 id="settings-backup-title" class="card__title">Manuelles lokales Backup</h2>
        <p class="card__desc">
          Sichere alle Bereiche (Berichtsheft, Unterlagen, Hausaufgaben, Anleitungen, Tabellen, Glossar, Papierkorb und Einstellungen)
          als JSON-Datei oder stelle einen früheren Stand vollständig wieder her.
        </p>
      </div>

      <div class="backup-actions">
        <button type="button" class="btn btn--primary" id="btn-export-backup">
          ${ICONS.download}
          <span>Alle Daten als JSON-Backup herunterladen</span>
        </button>

        <button type="button" class="btn btn--secondary" id="btn-import-backup">
          ${ICONS.upload}
          <span>Backup wiederherstellen</span>
        </button>
        <input
          type="file"
          id="input-backup-file"
          class="sr-only-input"
          accept=".json,application/json"
          aria-label="JSON-Backup-Datei auswählen"
        >
      </div>
    </section>

    <section class="card" aria-labelledby="settings-gemini-title">
      <div class="card__header">
        <h2 id="settings-gemini-title" class="card__title">KI-Chat (Google Gemini)</h2>
        <p class="card__desc">
          Verbinde deinen kostenlosen API-Key aus <a href="https://aistudio.google.com/apikey" target="_blank" rel="noopener noreferrer" class="ki-md-link">Google AI Studio</a>, um direkt in der App mit Gemini zu chatten.
        </p>
      </div>
      <div class="drive-client-row">
        <input
          type="password"
          id="input-settings-gemini-key"
          class="form-control"
          autocomplete="off"
          value="${escapeHtml(geminiConfig.apiKey || '')}"
        >
        <button type="button" class="btn btn--secondary btn--sm" id="btn-settings-save-gemini">
          ${ICONS.sparkle}
          <span>Speichern &amp; testen</span>
        </button>
      </div>
      <p class="form-hint" id="settings-gemini-hint">
        ${
          geminiConfig.apiKey
            ? `Verbunden · Aktives Modell: ${escapeHtml(geminiConfig.model)}`
            : 'Noch kein API-Key hinterlegt – wird privat bei dir (und in deinem privaten Google Drive) gespeichert.'
        }
      </p>
    </section>

    <section class="card" aria-labelledby="settings-storage-title">
      <div class="card__header">
        <h2 id="settings-storage-title" class="card__title">Lokaler Speicherstatus</h2>
        <p class="card__desc">
          Aktuelle Übersicht deiner gespeicherten Einträge.
        </p>
      </div>
      <div class="stats-grid">
        <div class="stat-box">
          <div class="stat-box__label">Berichtsheft</div>
          <div class="stat-box__value">${summary.counts.berichtsheft}</div>
        </div>
        <div class="stat-box">
          <div class="stat-box__label">Unterlagen (Dateien)</div>
          <div class="stat-box__value">${summary.counts.unterlagen}</div>
        </div>
        <div class="stat-box">
          <div class="stat-box__label">Hausaufgaben</div>
          <div class="stat-box__value">${summary.counts.hausaufgaben}</div>
        </div>
        <div class="stat-box">
          <div class="stat-box__label">Anleitungen</div>
          <div class="stat-box__value">${summary.counts.anleitungen}</div>
        </div>
        <div class="stat-box">
          <div class="stat-box__label">Tabellen</div>
          <div class="stat-box__value">${summary.counts.excel}</div>
        </div>
        <div class="stat-box">
          <div class="stat-box__label">Glossar</div>
          <div class="stat-box__value">${summary.counts.fremdwoerter}</div>
        </div>
        <div class="stat-box">
          <div class="stat-box__label">Im Papierkorb</div>
          <div class="stat-box__value">${summary.trashCount}</div>
        </div>
        <div class="stat-box">
          <div class="stat-box__label">Offline-Modus</div>
          <div class="stat-box__value">${swActive ? 'Aktiv' : swSupported ? 'Bereit' : 'Standard'}</div>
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
  const accountEl = container.querySelector('#drive-meta-account');
  const lastSyncEl = container.querySelector('#drive-meta-sync');
  const lastBackupEl = container.querySelector('#drive-meta-backup');
  const calSelect = container.querySelector('#select-google-calendar');
  const calRefreshBtn = container.querySelector('#btn-refresh-calendar');
  const calHintEl = container.querySelector('#google-calendar-hint');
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
      workerBadgeEl.textContent = workerActive ? 'Aktiv (0 Popups)' : 'Optional';
      workerBadgeEl.className = `drive-worker-badge ${workerActive ? 'drive-worker-badge--active' : ''}`;
    }

    const badge = formatDriveStatusBadge(driveState);
    if (statusPill) {
      statusPill.className = `drive-status-pill drive-status-pill--${badge.tone}${badge.pulsing ? ' is-pulsing' : ''}`;
    }
    if (statusLabel) {
      statusLabel.textContent = badge.label;
    }

    const showConnect = !driveState.connected || driveState.status === 'auth-required';
    const isBusy = driveState.status === 'connecting' || driveState.status === 'syncing';

    if (connectBtn) {
      connectBtn.hidden = !showConnect;
      connectBtn.disabled = isBusy;
      const span = connectBtn.querySelector('span');
      if (span) {
        span.textContent =
          driveState.status === 'auth-required'
            ? 'Erneut mit Google verbinden'
            : 'Mit Google verbinden';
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
          driveState.connected
            ? escapeHtml(driveState.calendarName || 'Hauptkalender')
            : 'Hauptkalender (nach Verbindung auswählbar)'
        }</option>`;
      }
    }

    if (calRefreshBtn) {
      calRefreshBtn.hidden = !driveState.connected;
      calRefreshBtn.disabled = isBusy || !navigator.onLine;
    }

    if (calHintEl) {
      if (driveState.connected) {
        const count = Array.isArray(driveState.calendarEvents) ? driveState.calendarEvents.length : 0;
        const syncPart = driveState.calendarLastSyncAt
          ? ` · Zuletzt geladen: ${formatDateTimeDE(driveState.calendarLastSyncAt)}`
          : '';
        calHintEl.textContent = `Aktiv: ${driveState.calendarName || 'Hauptkalender'} (${pluralizeDE(count, 'kommender Termin', 'kommende Termine')})${syncPart}`;
      } else {
        calHintEl.textContent =
          'Nach der Verbindung kannst du hier deinen Hauptkalender oder z. B. einen eigenen Ausbildungs-Kalender auswählen.';
      }
    }

    if (accountEl) {
      accountEl.textContent = driveState.connected
        ? driveState.userEmail || 'Verbunden'
        : 'Nicht verbunden';
    }
    if (lastSyncEl) {
      lastSyncEl.textContent = driveState.lastSyncAt
        ? formatDateTimeDE(driveState.lastSyncAt)
        : 'Noch nicht synchronisiert';
    }
    if (lastBackupEl) {
      lastBackupEl.textContent = driveState.lastBackupAt
        ? formatDateTimeDE(driveState.lastBackupAt)
        : 'Automatisch alle 7 Tage';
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
      showToast(
        saved
          ? 'Google OAuth Client-ID lokal gespeichert.'
          : 'Google OAuth Client-ID entfernt.',
        { tone: 'success' }
      );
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

  // Cloudflare Worker (popup-freie Dauer-Anmeldung) speichern & testen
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
          showToast('Cloudflare Worker aktiv – Google bleibt ab sofort ohne Popup verbunden.', {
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
        if (clientIdInput) clientIdInput.focus();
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
        showToast('Google Drive erfolgreich synchronisiert.', { tone: 'success' });
      } else if (result.reason === 'offline') {
        showToast('Du bist aktuell offline.', { tone: 'warning' });
      }
    });
  }

  // Google Kalender auswählen & Termine laden
  if (calSelect) {
    calSelect.addEventListener('change', async () => {
      const nextId = calSelect.value;
      const res = await selectGoogleCalendar(nextId);
      if (res?.ok) {
        showToast('Google Kalender gewechselt und Termine geladen.', { tone: 'success' });
      }
    });
  }

  if (calRefreshBtn) {
    calRefreshBtn.addEventListener('click', async () => {
      calRefreshBtn.disabled = true;
      try {
        const res = await syncGoogleCalendar({ interactive: true });
        if (res.ok) {
          showToast(
            `${pluralizeDE(res.events.length, 'kommender Termin', 'kommende Termine')} geladen.`,
            { tone: 'success' }
          );
        } else if (res.error) {
          showToast(res.error, { tone: 'danger', duration: 5000 });
        }
      } finally {
        calRefreshBtn.disabled = false;
      }
    });
  }

  // Trennen
  if (disconnectBtn) {
    disconnectBtn.addEventListener('click', async () => {
      const confirmed = await showConfirmDialog({
        title: 'Google Drive trennen?',
        message:
          'Die automatische Synchronisation wird gestoppt. Alle deine lokalen Daten und die bereits gespeicherten Dateien auf Google Drive bleiben vollständig erhalten.',
        confirmText: 'Trennen',
        cancelText: 'Abbrechen',
        destructive: true
      });
      if (!confirmed) return;

      await disconnectGoogleDrive();
      showToast('Google Drive wurde getrennt.', { tone: 'info' });
    });
  }

  // 1. Toggle: Abfrage-Modus dauerhaft in IndexedDB speichern
  const quizToggle = container.querySelector('#toggle-quiz-mode');
  if (quizToggle) {
    quizToggle.addEventListener('change', async () => {
      const enabled = Boolean(quizToggle.checked);
      try {
        await setSetting('quizModeEnabled', enabled);
        showToast(
          enabled
            ? 'Abfrage-Modus im Glossar aktiviert.'
            : 'Abfrage-Modus im Glossar deaktiviert.',
          { tone: 'success' }
        );
      } catch (err) {
        console.error('[Einstellungen] Speichern fehlgeschlagen:', err);
        quizToggle.checked = !enabled;
        showToast('Einstellung konnte nicht gespeichert werden.', { tone: 'danger' });
      }
    });
  }

  // 2. Manuelles JSON-Backup herunterladen
  const exportBtn = container.querySelector('#btn-export-backup');
  if (exportBtn) {
    exportBtn.addEventListener('click', async () => {
      exportBtn.disabled = true;
      try {
        const backup = await exportBackup();
        const jsonString = JSON.stringify(backup, null, 2);
        const blob = new Blob([jsonString], { type: 'application/json;charset=utf-8' });
        const url = URL.createObjectURL(blob);

        const link = document.createElement('a');
        link.href = url;
        link.download = `fisi-organizer-backup-${formatBackupDateSlug()}.json`;
        document.body.appendChild(link);
        link.click();
        link.remove();

        window.setTimeout(() => URL.revokeObjectURL(url), 1000);
        showToast('JSON-Backup erfolgreich heruntergeladen.', { tone: 'success' });
      } catch (err) {
        console.error('[Backup] Export fehlgeschlagen:', err);
        showToast('Backup konnte nicht erstellt werden.', { tone: 'danger' });
      } finally {
        exportBtn.disabled = false;
      }
    });
  }

  // 3. Manuelles JSON-Backup wiederherstellen
  const importBtn = container.querySelector('#btn-import-backup');
  const fileInput = container.querySelector('#input-backup-file');

  if (importBtn && fileInput) {
    importBtn.addEventListener('click', () => {
      fileInput.value = '';
      fileInput.click();
    });

    fileInput.addEventListener('change', async () => {
      const file = fileInput.files && fileInput.files[0];
      if (!file) return;

      let parsed;
      try {
        const text = await file.text();
        parsed = JSON.parse(text);
      } catch (err) {
        console.error('[Backup] JSON-Parsing fehlgeschlagen:', err);
        showToast('Die gewählte Datei ist kein gültiges JSON.', { tone: 'danger' });
        return;
      }

      const validation = validateBackup(parsed);
      if (!validation.valid) {
        showToast(validation.error || 'Ungültige Backup-Datei.', { tone: 'danger', duration: 4800 });
        return;
      }

      const { summary: backupSummary } = validation;
      const detailsHtml = `
        <strong>Inhalt des Backups${backupSummary.exportedAt ? ` (${escapeHtml(formatDateTimeDE(backupSummary.exportedAt))})` : ''}:</strong>
        <ul>
          <li>Berichtsheft: ${backupSummary.counts[STORES.BERICHTSHEFT].active} aktiv</li>
          <li>Unterlagen: ${backupSummary.counts[STORES.UNTERLAGEN].active} aktiv</li>
          <li>Hausaufgaben: ${backupSummary.counts[STORES.HAUSAUFGABEN]?.active ?? 0} aktiv</li>
          <li>Anleitungen: ${backupSummary.counts[STORES.ANLEITUNGEN].active} aktiv</li>
          <li>Tabellen: ${backupSummary.counts[STORES.EXCEL].active} aktiv</li>
          <li>Glossar: ${backupSummary.counts[STORES.FREMDWOERTER].active} aktiv</li>
          <li>Papierkorb: ${pluralizeDE(backupSummary.totalTrash, 'Eintrag', 'Einträge')}</li>
        </ul>
      `;

      const confirmed = await showConfirmDialog({
        title: 'Backup wiederherstellen?',
        message:
          'Die aktuellen lokalen Daten werden durch den Inhalt der Backup-Datei ersetzt. Möchtest du fortfahren?',
        detailsHtml,
        confirmText: 'Jetzt wiederherstellen',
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

  // Gemini KI-Chat API-Key speichern & prüfen
  const geminiKeyInput = container.querySelector('#input-settings-gemini-key');
  const geminiSaveBtn = container.querySelector('#btn-settings-save-gemini');
  const geminiHint = container.querySelector('#settings-gemini-hint');
  if (geminiKeyInput && geminiSaveBtn) {
    geminiSaveBtn.addEventListener('click', async () => {
      const entered = geminiKeyInput.value.trim();
      if (!entered) {
        await saveGeminiConfig({ apiKey: '' });
        if (geminiHint) {
          geminiHint.textContent = 'API-Key entfernt.';
        }
        showToast('Gemini API-Key entfernt.', { tone: 'info' });
        return;
      }
      geminiSaveBtn.disabled = true;
      try {
        const models = await fetchAvailableGeminiModels(entered, { force: true });
        const bestModel = models[0]?.id || geminiConfig.model;
        await saveGeminiConfig({ apiKey: entered, model: bestModel });
        if (geminiHint) {
          geminiHint.textContent = `Verbunden · Aktives Modell: ${bestModel}`;
        }
        showToast('Gemini API-Key gespeichert & erfolgreich getestet!', { tone: 'success' });
      } catch (err) {
        showToast(err?.message || 'Gemini API-Key konnte nicht geprüft werden.', {
          tone: 'danger',
          duration: 5500
        });
      } finally {
        geminiSaveBtn.disabled = false;
      }
    });
  }
}
