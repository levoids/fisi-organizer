/**
 * FISI-Organizer · Haupteinstiegspunkt (Phase 1 + Phase 2)
 * - Startet sofort ohne PIN/Passwortabfrage
 * - Öffnet IndexedDB & legt Standard-Einstellungen an
 * - Löscht beim App-Start automatisch Papierkorb-Einträge älter als 14 Tage
 * - Synchronisiert Desktop-Seitenleiste & Papierkorb-Badge
 * - Unterstützt Haupt- und Unteransichten (z. B. #berichtsheft/<id>) inkl. Auto-Save-Flush
 * - Registriert Service Worker für Offline-Betrieb
 */

import {
  STORES,
  ensureDefaultSettings,
  getActiveRecords,
  getAllDeletedItems,
  openDB,
  purgeExpiredTrash,
  subscribeDBChanges
} from './db.js';
import { TRASH_RETENTION_DAYS, pluralizeDE } from './date-utils.js';
import { ICONS, escapeHtml, showToast } from './ui.js';
import {
  getDriveState,
  initGoogleDriveSync,
  subscribeDriveStatus,
  subscribeRemoteSyncData,
  syncWithGoogleDrive
} from './google-drive.js';
import { openGlobalSearchModal } from './global-search.js';
import { syncSmartCalendarSeries, syncVacationsToGoogleCalendar } from './smart-calendar-series.js';
import { renderDashboardView } from './views/dashboard.js';
import { renderBerichtsheftView } from './views/berichtsheft.js';
import { renderAnleitungenView, renderUnterlagenView } from './views/unterlagen.js';
import { renderHausaufgabenView } from './views/hausaufgaben.js';
import { renderExcelView } from './views/excel.js';
import { renderFremdwoerterView } from './views/fremdwoerter.js';
import { renderGedankenView } from './views/gedanken.js';
import { renderTrashView } from './views/trash.js';
import { formatDriveStatusBadge, renderSettingsView } from './views/settings.js';

const NAV_ITEMS = [
  { id: 'startseite', label: 'Startseite', icon: ICONS.home, group: 'main' },
  { id: 'berichtsheft', label: 'Berichtsheft', icon: ICONS.berichtsheft, group: 'main' },
  { id: 'unterlagen', label: 'Unterlagen', icon: ICONS.unterlagen, group: 'main' },
  { id: 'hausaufgaben', label: 'Hausaufgaben', icon: ICONS.homework, group: 'main' },
  { id: 'anleitungen', label: 'Anleitungen', icon: ICONS.guide, group: 'main' },
  { id: 'geteilte-dateien', label: 'Geteilte Dateien', icon: ICONS.sharedFiles, group: 'main' },
  { id: 'glossar', label: 'Glossar', icon: ICONS.fremdwoerter, group: 'main' },
  { id: 'gedanken', label: 'Gedanken', icon: ICONS.thoughts, group: 'main' },
  { id: 'papierkorb', label: 'Papierkorb', icon: ICONS.papierkorb, group: 'system' },
  { id: 'einstellungen', label: 'Einstellungen', icon: ICONS.einstellungen, group: 'system' }
];

const VALID_ROUTES = new Set(NAV_ITEMS.map((item) => item.id));
let currentRoute = 'startseite';
let currentSubId = null;
let currentCleanups = [];
let renderToken = 0;
let activePreserveScrollY = null;

function normalizeRouteName(rawRoute) {
  const lower = String(rawRoute || '').toLowerCase();
  if (lower === 'excel' || lower === 'tabellen') return 'geteilte-dateien';
  if (lower === 'fremdwoerter') return 'glossar';
  return VALID_ROUTES.has(lower) ? lower : 'startseite';
}

function parseRouteFromHash() {
  const raw = window.location.hash.replace(/^#\/?/, '').trim();
  if (!raw) return { route: 'startseite', subId: null };

  const [head, ...rest] = raw.split('/');
  const route = normalizeRouteName(head);
  const subId = rest.length > 0 ? decodeURIComponent(rest.join('/')) : null;

  return { route, subId: subId || null };
}

function buildNavigation() {
  const sidebarNav = document.getElementById('sidebar-nav');

  if (sidebarNav) {
    const mainItems = NAV_ITEMS.filter((item) => item.group === 'main');
    const systemItems = NAV_ITEMS.filter((item) => item.group === 'system');

    const renderSidebarButton = (item) => `
      <button
        type="button"
        class="nav-item"
        data-route="${item.id}"
        aria-label="${escapeHtml(item.label)}"
        title="${escapeHtml(item.label)}"
      >
        <span class="nav-item__icon">${item.icon}</span>
        <span class="nav-item__label">${escapeHtml(item.label)}</span>
        ${item.id === 'hausaufgaben' ? '<span class="nav-item__badge nav-item__badge--accent" data-homework-badge hidden>0</span>' : ''}
        ${item.id === 'papierkorb' ? '<span class="nav-item__badge" data-trash-badge hidden>0</span>' : ''}
      </button>
    `;

    sidebarNav.innerHTML = `
      ${mainItems.map(renderSidebarButton).join('')}
      <div class="sidebar__divider" role="separator"></div>
      ${systemItems.map(renderSidebarButton).join('')}
    `;
  }

  document.querySelectorAll('[data-route]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const target = btn.dataset.route;
      if (target) navigate(target);
    });
  });
}

function updateActiveNavUI(route) {
  document.querySelectorAll('[data-route]').forEach((btn) => {
    const isActive = btn.dataset.route === route;
    btn.classList.toggle('is-active', isActive);
    if (isActive) {
      btn.setAttribute('aria-current', 'page');
    } else {
      btn.removeAttribute('aria-current');
    }
  });
}

async function refreshSidebarBadges() {
  try {
    const [deleted, activeHomework] = await Promise.all([
      getAllDeletedItems(),
      getActiveRecords(STORES.HAUSAUFGABEN)
    ]);

    const trashCount = deleted.length;
    document.querySelectorAll('[data-trash-badge]').forEach((badge) => {
      if (trashCount > 0) {
        badge.hidden = false;
        badge.textContent = trashCount > 99 ? '99+' : String(trashCount);
      } else {
        badge.hidden = true;
        badge.textContent = '0';
      }
    });

    const openHomeworkCount = activeHomework.filter((hw) => hw && !hw.completed).length;
    document.querySelectorAll('[data-homework-badge]').forEach((badge) => {
      if (openHomeworkCount > 0) {
        badge.hidden = false;
        badge.textContent = openHomeworkCount > 99 ? '99+' : String(openHomeworkCount);
      } else {
        badge.hidden = true;
        badge.textContent = '0';
      }
    });
  } catch (err) {
    console.error('[App] Seitenleisten-Badges konnten nicht aktualisiert werden:', err);
  }
}

async function runCurrentCleanup() {
  if (currentCleanups.length === 0) return;
  const fns = currentCleanups;
  currentCleanups = [];
  for (const fn of fns) {
    if (typeof fn !== 'function') continue;
    try {
      await fn();
    } catch (err) {
      console.error('[App] View-Cleanup fehlgeschlagen:', err);
    }
  }
}

export async function navigate(targetPath, options = {}) {
  const raw = String(targetPath || 'startseite').replace(/^#\/?/, '').trim();
  const [head, ...rest] = raw.split('/');
  const route = normalizeRouteName(head);
  const subId = rest.length > 0 ? rest.join('/') : null;
  const normalizedHash = subId ? `#${route}/${encodeURIComponent(subId)}` : `#${route}`;

  const { updateHash = true } = options;

  await runCurrentCleanup();

  if (updateHash && window.location.hash !== normalizedHash) {
    window.location.hash = normalizedHash;
    return;
  }

  currentRoute = route;
  currentSubId = subId;
  await renderCurrentView();
}

async function renderCurrentView(options = {}) {
  const { preserveScroll = false } = options;
  const viewContainer = document.getElementById('app-view');
  if (!viewContainer) return;

  if (preserveScroll) {
    if (activePreserveScrollY === null) {
      activePreserveScrollY = window.scrollY;
    }
    if (viewContainer.offsetHeight > 0 && !viewContainer.style.minHeight) {
      viewContainer.style.minHeight = `${viewContainer.offsetHeight}px`;
    }
  } else {
    activePreserveScrollY = null;
    viewContainer.style.minHeight = '';
  }

  const targetScrollY = preserveScroll ? activePreserveScrollY : 0;
  let userScrolledDuringRender = false;
  const markUserScrolled = () => {
    userScrolledDuringRender = true;
  };
  if (preserveScroll) {
    window.addEventListener('wheel', markUserScrolled, { passive: true, once: true });
    window.addEventListener('touchmove', markUserScrolled, { passive: true, once: true });
  }
  const cleanupScrollListeners = () => {
    window.removeEventListener('wheel', markUserScrolled);
    window.removeEventListener('touchmove', markUserScrolled);
  };
  const token = ++renderToken;
  await runCurrentCleanup();
  updateActiveNavUI(currentRoute);

  const context = {
    navigate: (route) => navigate(route),
    subId: currentSubId,
    isActive: () => token === renderToken,
    registerCleanup: (fn) => {
      if (typeof fn === 'function' && token === renderToken) {
        currentCleanups.push(fn);
      }
    }
  };

  try {
    if (currentRoute === 'startseite') {
      await renderDashboardView(viewContainer, context);
    } else if (currentRoute === 'berichtsheft') {
      await renderBerichtsheftView(viewContainer, context);
    } else if (currentRoute === 'unterlagen') {
      await renderUnterlagenView(viewContainer, context);
    } else if (currentRoute === 'hausaufgaben') {
      await renderHausaufgabenView(viewContainer, context);
    } else if (currentRoute === 'anleitungen') {
      await renderAnleitungenView(viewContainer, context);
    } else if (currentRoute === 'geteilte-dateien') {
      await renderExcelView(viewContainer, context);
    } else if (currentRoute === 'glossar') {
      await renderFremdwoerterView(viewContainer, context);
    } else if (currentRoute === 'gedanken') {
      await renderGedankenView(viewContainer, context);
    } else if (currentRoute === 'papierkorb') {
      await renderTrashView(viewContainer, context);
    } else if (currentRoute === 'einstellungen') {
      await renderSettingsView(viewContainer, context);
    } else {
      await renderDashboardView(viewContainer, context);
    }

    if (token === renderToken) {
      if (preserveScroll) {
        if (!userScrolledDuringRender) {
          window.scrollTo({ top: targetScrollY, behavior: 'instant' });
        }
        requestAnimationFrame(() => {
          cleanupScrollListeners();
          if (token === renderToken) {
            if (!userScrolledDuringRender) {
              window.scrollTo({ top: targetScrollY, behavior: 'instant' });
            }
            viewContainer.style.minHeight = '';
            if (!userScrolledDuringRender) {
              window.scrollTo({ top: targetScrollY, behavior: 'instant' });
            }
            activePreserveScrollY = null;
          }
        });
      } else {
        cleanupScrollListeners();
        viewContainer.style.minHeight = '';
        activePreserveScrollY = null;
        window.scrollTo({ top: 0, behavior: 'instant' });
      }
    } else {
      cleanupScrollListeners();
    }
  } catch (err) {
    cleanupScrollListeners();
    viewContainer.style.minHeight = '';
    activePreserveScrollY = null;
    console.error(`[App] Ansicht "${currentRoute}" konnte nicht gerendert werden:`, err);
    viewContainer.innerHTML = `
      <section class="empty-state">
        <h2 class="empty-state__title">Ansicht konnte nicht geladen werden</h2>
        <p class="empty-state__desc">${escapeHtml(err.message || 'Unbekannter Fehler beim Laden der Daten.')}</p>
      </section>
    `;
  }
}

async function registerServiceWorker() {
  if (!('serviceWorker' in navigator)) return;

  if (!window.location.protocol.startsWith('http')) return;

  try {
    await navigator.serviceWorker.register('./sw.js', { scope: './', updateViaCache: 'none' });
  } catch (err) {
    console.warn('[PWA] Service Worker konnte nicht registriert werden:', err);
  }
}

function updateSidebarStatusPill(driveState) {
  const pill = document.getElementById('sidebar-storage-status');
  if (!pill) return;
  const label = pill.querySelector('.status-pill__label');

  if (!driveState || !driveState.connected) {
    pill.className = 'status-pill status-pill--btn';
    if (label) label.textContent = 'Offline bereit';
    pill.title = 'Einstellungen öffnen (Google Drive verbinden)';
    return;
  }

  const badge = formatDriveStatusBadge(driveState);
  pill.className = `status-pill status-pill--btn status-pill--${badge.tone}${badge.pulsing ? ' is-pulsing' : ''}`;
  if (label) {
    label.textContent = `Drive · ${badge.shortLabel || badge.label}`;
  }
  pill.title =
    driveState.status === 'auth-required' || driveState.status === 'error'
      ? 'Google-Sitzung (60 Min.) abgelaufen – 1 Klick genügt zum Fortsetzen'
      : 'Synchronisiert automatisch alle 2 Min. · Klicken für sofortigen Abgleich';
}

function initSidebarQuickActions() {
  const searchBtn = document.getElementById('btn-sidebar-search');
  if (searchBtn) {
    searchBtn.addEventListener('click', () => {
      openGlobalSearchModal({ navigate });
    });
  }

  // Optionales Tastenkürzel Strg+K / Cmd+K als Bonus
  document.addEventListener('keydown', (event) => {
    if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'k') {
      event.preventDefault();
      openGlobalSearchModal({ navigate });
    }
  });

  // 1-Klick-Reconnect / Manueller Sync direkt über die Status-Pille unten links
  const statusPill = document.getElementById('sidebar-storage-status');
  if (statusPill) {
    statusPill.addEventListener('click', async () => {
      const ds = getDriveState();
      if (!ds || !ds.connected) {
        navigate('einstellungen');
        return;
      }
      if (!navigator.onLine) {
        showToast('Du bist aktuell offline.', { tone: 'warning' });
        return;
      }
      const needsAuth = ds.status === 'auth-required' || ds.status === 'error';
      const res = await syncWithGoogleDrive({ interactive: true });
      if (res.ok) {
        showToast(
          needsAuth ? 'Google Drive wieder verbunden & synchronisiert.' : 'Synchronisation abgeschlossen.',
          { tone: 'success' }
        );
      } else if (res.reason === 'auth-required') {
        showToast('Google-Anmeldung wurde abgebrochen – bitte erneut versuchen.', { tone: 'warning' });
      }
    });
  }
}

const SPOTLIGHT_SELECTOR = [
  '.btn',
  '.tile-card',
  '.cal-day',
  '.nav-item',
  '.sidebar-search-btn',
  '.status-pill--btn',
  '.schedule-strip',
  '.reminder-banner',
  '.progress-card',
  '.hw-card',
  '.hw-link-chip--card',
  '.wochenplan-filter-btn',
  '.week-card',
  '.day-card',
  '.batch-pdf-item',
  '.folder-card',
  '.doc-row',
  '.note-card',
  '.move-folder-item',
  '.sheet-row',
  '.glossary-card',
  '.trash-item',
  '.blockplan-row',
  '.smart-series-card',
  '.important-dates-list__item--link',
  '.global-search__item'
].join(', ');

function initButtonPointerSpotlight() {
  let rafId = null;
  let pendingEvent = null;
  let scrollPauseUntil = 0;
  const lastCoords = new WeakMap();

  const applySpotlight = () => {
    rafId = null;
    const ev = pendingEvent;
    pendingEvent = null;
    if (!ev || performance.now() < scrollPauseUntil) return;

    const target = ev.target;
    const node = target && typeof target.closest === 'function' ? target.closest(SPOTLIGHT_SELECTOR) : null;
    if (!node) return;

    const rect = node.getBoundingClientRect();
    const x = Math.round(ev.clientX - rect.left);
    const y = Math.round(ev.clientY - rect.top);
    const prev = lastCoords.get(node);
    if (prev && prev.x === x && prev.y === y) return;

    lastCoords.set(node, { x, y });
    node.style.setProperty('--mouse-x', `${x}px`);
    node.style.setProperty('--mouse-y', `${y}px`);
  };

  document.addEventListener(
    'pointermove',
    (event) => {
      if (event.pointerType === 'touch') return;
      if (performance.now() < scrollPauseUntil) return;
      pendingEvent = event;
      if (rafId === null) {
        rafId = window.requestAnimationFrame(applySpotlight);
      }
    },
    { passive: true }
  );

  // Im Split-Screen beim Verlassen des Fensters oder aktivem Scrollen laufende rAF-Updates sauber abbrechen
  const cancelPending = () => {
    pendingEvent = null;
    if (rafId !== null) {
      window.cancelAnimationFrame(rafId);
      rafId = null;
    }
  };
  const pauseDuringScroll = () => {
    scrollPauseUntil = performance.now() + 120;
    cancelPending();
  };
  window.addEventListener('scroll', pauseDuringScroll, { passive: true });
  window.addEventListener('wheel', pauseDuringScroll, { passive: true });
  window.addEventListener('blur', cancelPending);
  document.addEventListener('pointerleave', cancelPending);
}

async function bootstrap() {
  buildNavigation();
  initSidebarQuickActions();
  initButtonPointerSpotlight();

  try {
    await openDB();
    await ensureDefaultSettings();

    // Automatische 14-Tage-Bereinigung des Papierkorbs direkt beim App-Start
    const { purgedCount } = await purgeExpiredTrash(TRASH_RETENTION_DAYS);
    if (purgedCount > 0) {
      showToast(
        `${pluralizeDE(purgedCount, 'abgelaufener Eintrag', 'abgelaufene Einträge')} (> ${TRASH_RETENTION_DAYS} Tage) wurden automatisch aus dem Papierkorb entfernt.`,
        { tone: 'info', duration: 5000 }
      );
    }

    updateSidebarStatusPill(getDriveState());
  } catch (err) {
    console.error('[App] Datenbank-Initialisierung fehlgeschlagen:', err);
    showToast('Lokaler Speicher konnte nicht geladen werden.', { tone: 'danger', duration: 6000 });
  }

  const runCalendarAutomationSync = async ({ showFeedback = false } = {}) => {
    const [vacRes, seriesRes] = await Promise.all([
      syncVacationsToGoogleCalendar({ interactive: false }).catch(() => ({ ok: false, syncedCount: 0 })),
      syncSmartCalendarSeries({ interactive: false }).catch(() => ({ ok: false, syncedCount: 0 }))
    ]);
    const totalChanged = (vacRes?.syncedCount || 0) + (seriesRes?.syncedCount || 0);
    if (totalChanged > 0) {
      if (showFeedback) {
        const msg =
          vacRes?.syncedCount > 0 && seriesRes?.syncedCount > 0
            ? 'Urlaub im Google Kalender eingetragen & Team-Meeting angepasst'
            : vacRes?.syncedCount > 0
              ? 'Urlaub als ganztägiger Termin im Google Kalender eingetragen'
              : 'Regelmäßige Termine im Google Kalender an Urlaub angepasst';
        showToast(msg, { tone: 'success' });
      }
      const modalOpen = Boolean(document.querySelector('#modal-root .modal-backdrop'));
      if (!modalOpen && currentRoute === 'startseite') {
        renderCurrentView({ preserveScroll: true });
      }
    }
  };

  subscribeDBChanges((event) => {
    refreshSidebarBadges();
    if (
      event?.storeName === STORES.SETTINGS &&
      event?.id === 'wochenplanVacations' &&
      !event?.fromSync
    ) {
      runCalendarAutomationSync({ showFeedback: true });
    }
  });

  let driveWasSyncing = false;
  subscribeDriveStatus((driveState) => {
    updateSidebarStatusPill(driveState);
    if (driveState.status === 'syncing') {
      driveWasSyncing = true;
    } else if (driveWasSyncing && driveState.status === 'synced') {
      driveWasSyncing = false;
      runCalendarAutomationSync({ showFeedback: false });
    } else if (driveState.status !== 'syncing') {
      driveWasSyncing = false;
    }
  });

  subscribeRemoteSyncData(() => {
    refreshSidebarBadges();
    const modalOpen = Boolean(document.querySelector('#modal-root .modal-backdrop'));
    const activeTag = document.activeElement?.tagName;
    const isTyping = activeTag === 'INPUT' || activeTag === 'TEXTAREA' || activeTag === 'SELECT';
    if (!modalOpen && !isTyping && currentRoute !== 'einstellungen') {
      renderCurrentView({ preserveScroll: true });
    }
  });

  // Google-Drive-Zustand & Offline-Kalender-Cache vor dem ersten Render aus IndexedDB laden
  try {
    await initGoogleDriveSync();
  } catch (err) {
    console.warn('[Drive] Initialisierung fehlgeschlagen:', err);
  }

  await refreshSidebarBadges();

  const initial = parseRouteFromHash();
  currentRoute = initial.route;
  currentSubId = initial.subId;
  await renderCurrentView();

  window.addEventListener('hashchange', async () => {
    const parsed = parseRouteFromHash();
    currentRoute = parsed.route;
    currentSubId = parsed.subId;
    await renderCurrentView();
  });

  registerServiceWorker();
}

bootstrap();
