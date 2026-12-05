/**
 * Globale Schnellsuche über alle Bereiche des FISI-Organizers:
 * Berichtsheft, Unterlagen, Anleitungen, Tabellen und Glossar.
 * Öffnet per Klick auf den „Suchen“-Button in der Seitenleiste (oder optional Strg+K).
 */

import { STORES, getActiveRecords } from './db.js';
import { formatShortDateDE } from './date-utils.js';
import { ICONS, escapeHtml } from './ui.js';

function buildSnippet(text, query, maxLen = 96) {
  const clean = String(text || '').replace(/\s+/g, ' ').trim();
  if (!clean) return '';
  const idx = clean.toLowerCase().indexOf(query);
  if (idx === -1 || clean.length <= maxLen) {
    return clean.length > maxLen ? `${clean.slice(0, maxLen - 1)}…` : clean;
  }
  const start = Math.max(0, idx - 26);
  const end = Math.min(clean.length, start + maxLen);
  return `${start > 0 ? '…' : ''}${clean.slice(start, end)}${end < clean.length ? '…' : ''}`;
}

/**
 * Durchsucht alle 5 aktiven Bereiche nach einer Suchanfrage.
 * @param {string} rawQuery
 * @param {{ berichtsheft: any[], unterlagen: any[], anleitungen: any[], excel: any[], fremdwoerter: any[] }} data
 */
function runSearch(rawQuery, data) {
  const q = String(rawQuery || '').trim().toLowerCase();
  if (!q) return [];

  const results = [];

  // 1. Berichtsheft
  for (const week of data.berichtsheft) {
    const kwText = `KW ${week.week} / ${week.year} ${week.title || ''} ${formatShortDateDE(week.startDate)} ${formatShortDateDE(week.endDate)}`;
    const dayTexts = (Array.isArray(week.days) ? week.days : [])
      .map((d) => `${d.label || ''} ${d.type || ''} ${d.content || ''}`)
      .join(' ');
    const haystack = `${kwText} ${dayTexts}`.toLowerCase();
    if (!haystack.includes(q)) continue;

    const matchingDay = (week.days || []).find((d) =>
      String(d.content || '').toLowerCase().includes(q)
    );
    results.push({
      id: `bh_${week.id}`,
      section: 'Berichtsheft',
      icon: ICONS.berichtsheft,
      title: `KW ${week.week} / ${week.year}`,
      subtitle: matchingDay
        ? `${matchingDay.label}: ${buildSnippet(matchingDay.content, q)}`
        : `${formatShortDateDE(week.startDate)} – ${formatShortDateDE(week.endDate)}`,
      route: `berichtsheft/${week.id}`,
      score: kwText.toLowerCase().includes(q) ? 2 : 1
    });
  }

  // 2. Unterlagen & 3. Anleitungen
  const librarySpecs = [
    { items: data.unterlagen, section: 'Unterlagen', routeBase: 'unterlagen', icon: ICONS.unterlagen },
    { items: data.anleitungen, section: 'Anleitungen', routeBase: 'anleitungen', icon: ICONS.guide }
  ];

  for (const spec of librarySpecs) {
    for (const item of spec.items) {
      const title = item.title || item.fileName || 'Unbenannt';
      const content = item.kind === 'note' ? item.content || '' : '';
      const haystack = `${title} ${item.fileName || ''} ${content}`.toLowerCase();
      if (!haystack.includes(q)) continue;

      const kindLabel =
        item.kind === 'folder' ? 'Ordner' : item.kind === 'note' ? 'Notiz / Anleitung' : 'Datei';
      const targetRoute =
        item.kind === 'folder'
          ? `${spec.routeBase}/${item.id}`
          : item.parentId
            ? `${spec.routeBase}/${item.parentId}`
            : spec.routeBase;

      results.push({
        id: `${spec.routeBase}_${item.id}`,
        section: spec.section,
        icon: item.kind === 'folder' ? ICONS.folder : spec.icon,
        title,
        subtitle: content ? buildSnippet(content, q) : kindLabel,
        route: targetRoute,
        score: title.toLowerCase().includes(q) ? 3 : 1
      });
    }
  }

  // 3b. Hausaufgaben
  for (const hw of data.hausaufgaben || []) {
    const title = hw.title || 'Unbenannte Hausaufgabe';
    const subText = (hw.subtasks || []).map((s) => s.text || '').join(' ');
    const attText = (hw.attachments || []).map((a) => a.fileName || '').join(' ');
    const haystack = `${title} ${hw.subject || ''} ${hw.description || ''} ${hw.priority || ''} ${subText} ${attText}`.toLowerCase();
    if (!haystack.includes(q)) continue;

    const parts = [];
    if (hw.subject) parts.push(hw.subject);
    if (hw.dueDate) parts.push(`Fällig: ${formatShortDateDE(hw.dueDate)}`);
    parts.push(hw.completed ? 'Erledigt' : 'Offen');

    results.push({
      id: `hw_${hw.id}`,
      section: 'Hausaufgaben',
      icon: ICONS.homework,
      title,
      subtitle: hw.description ? buildSnippet(hw.description, q) : parts.join(' · '),
      route: 'hausaufgaben',
      score: title.toLowerCase().includes(q) ? 3 : 1
    });
  }

  // 4. Tabellen
  for (const item of data.excel) {
    const title = item.title || item.fileName || 'Unbenannte Tabelle';
    const noteText = item.note || item.url || '';
    let cellMatch = '';
    if (Array.isArray(item.rows)) {
      outer: for (const row of item.rows) {
        if (!Array.isArray(row)) continue;
        for (const cell of row) {
          const val = String(cell ?? '');
          if (val.toLowerCase().includes(q)) {
            cellMatch = val;
            break outer;
          }
        }
      }
    }
    const haystack = `${title} ${noteText} ${cellMatch}`.toLowerCase();
    if (!haystack.includes(q)) continue;

    results.push({
      id: `tbl_${item.id}`,
      section: 'Tabellen',
      icon: item.kind === 'link' ? ICONS.link : ICONS.excel,
      title,
      subtitle:
        item.kind === 'link'
          ? `Team-Link${item.note ? ` · ${buildSnippet(item.note, q, 64)}` : ''}`
          : cellMatch
            ? `Zelle: ${buildSnippet(cellMatch, q, 70)}`
            : 'Eigene Tabelle',
      route: item.kind === 'link' ? 'tabellen' : `tabellen/${item.id}`,
      externalUrl: item.kind === 'link' ? item.url || null : null,
      score: title.toLowerCase().includes(q) ? 3 : 1
    });
  }

  // 5. Glossar
  for (const term of data.fremdwoerter) {
    const title = term.term || 'Unbenannter Begriff';
    const haystack = `${title} ${term.category || ''} ${term.explanation || ''}`.toLowerCase();
    if (!haystack.includes(q)) continue;

    results.push({
      id: `gl_${term.id}`,
      section: 'Glossar',
      icon: ICONS.fremdwoerter,
      title,
      subtitle: term.explanation
        ? buildSnippet(term.explanation, q)
        : term.category || 'Glossar-Eintrag',
      route: 'glossar',
      score: title.toLowerCase().includes(q) ? 3 : 1
    });
  }

  return results
    .sort((a, b) => b.score - a.score || a.title.localeCompare(b.title, 'de'))
    .slice(0, 30);
}

/**
 * Öffnet das globale Such-Modal über alle Bereiche.
 * @param {{ navigate: (route: string) => void }} options
 */
export async function openGlobalSearchModal({ navigate }) {
  const root = document.getElementById('modal-root');
  if (!root) return;

  const previouslyFocused = document.activeElement;

  const [berichtsheft, unterlagen, hausaufgaben, anleitungen, excel, fremdwoerter] = await Promise.all([
    getActiveRecords(STORES.BERICHTSHEFT),
    getActiveRecords(STORES.UNTERLAGEN),
    getActiveRecords(STORES.HAUSAUFGABEN),
    getActiveRecords(STORES.ANLEITUNGEN),
    getActiveRecords(STORES.EXCEL),
    getActiveRecords(STORES.FREMDWOERTER)
  ]);

  const dataset = { berichtsheft, unterlagen, hausaufgaben, anleitungen, excel, fremdwoerter };
  let activeIndex = 0;
  let currentHits = [];

  const backdrop = document.createElement('div');
  backdrop.className = 'modal-backdrop';
  backdrop.innerHTML = `
    <div class="modal-dialog modal-dialog--search" role="dialog" aria-modal="true" aria-label="Alles durchsuchen">
      <div class="global-search__head">
        <span class="global-search__icon">${ICONS.search}</span>
        <input
          type="search"
          id="input-global-search"
          class="global-search__input"
          placeholder="Berichtsheft, Unterlagen, Anleitungen, Tabellen & Glossar durchsuchen…"
          autocomplete="off"
          spellcheck="false"
        >
        <button type="button" class="btn btn--ghost btn--sm" data-gs-close>Schließen</button>
      </div>
      <div class="global-search__body" id="global-search-results" role="listbox">
        <p class="global-search__empty">
          Tippe einen Begriff, Dateinamen, eine KW oder einen Fachbegriff ein.
        </p>
      </div>
    </div>
  `;

  root.innerHTML = '';
  root.appendChild(backdrop);

  const inputEl = backdrop.querySelector('#input-global-search');
  const resultsEl = backdrop.querySelector('#global-search-results');

  const close = () => {
    document.removeEventListener('keydown', onKeyDown);
    backdrop.classList.remove('is-visible');
    window.setTimeout(() => {
      if (backdrop.parentNode === root) {
        root.innerHTML = '';
      }
      if (previouslyFocused && typeof previouslyFocused.focus === 'function') {
        previouslyFocused.focus({ preventScroll: true });
      }
    }, 150);
  };

  const openHit = (hit) => {
    if (!hit) return;
    close();
    if (hit.externalUrl) {
      window.open(hit.externalUrl, '_blank', 'noopener,noreferrer');
      return;
    }
    if (navigate && hit.route) {
      navigate(hit.route);
    }
  };

  const renderResults = (query) => {
    const trimmed = String(query || '').trim();
    if (!trimmed) {
      currentHits = [];
      activeIndex = 0;
      resultsEl.innerHTML = `
        <p class="global-search__empty">
          Tippe einen Begriff, Dateinamen, eine KW oder einen Fachbegriff ein.
        </p>
      `;
      return;
    }

    currentHits = runSearch(trimmed, dataset);
    activeIndex = 0;

    if (currentHits.length === 0) {
      resultsEl.innerHTML = `
        <p class="global-search__empty">
          Keine Treffer für „${escapeHtml(trimmed)}“.
        </p>
      `;
      return;
    }

    resultsEl.innerHTML = currentHits
      .map(
        (hit, idx) => `
          <button
            type="button"
            class="global-search__item ${idx === activeIndex ? 'is-selected' : ''}"
            data-gs-idx="${idx}"
            role="option"
            aria-selected="${idx === activeIndex ? 'true' : 'false'}"
          >
            <span class="global-search__item-icon">${hit.icon}</span>
            <span class="global-search__item-main">
              <span class="global-search__item-title">${escapeHtml(hit.title)}</span>
              ${hit.subtitle ? `<span class="global-search__item-sub">${escapeHtml(hit.subtitle)}</span>` : ''}
            </span>
            <span class="global-search__item-badge">${escapeHtml(hit.section)}</span>
          </button>
        `
      )
      .join('');
  };

  const updateSelectionUI = () => {
    resultsEl.querySelectorAll('[data-gs-idx]').forEach((el) => {
      const idx = Number(el.dataset.gsIdx);
      const selected = idx === activeIndex;
      el.classList.toggle('is-selected', selected);
      el.setAttribute('aria-selected', selected ? 'true' : 'false');
      if (selected) {
        el.scrollIntoView({ block: 'nearest' });
      }
    });
  };

  const onKeyDown = (event) => {
    if (event.key === 'Escape') {
      event.preventDefault();
      close();
      return;
    }
    if (currentHits.length === 0) return;
    if (event.key === 'ArrowDown') {
      event.preventDefault();
      activeIndex = (activeIndex + 1) % currentHits.length;
      updateSelectionUI();
    } else if (event.key === 'ArrowUp') {
      event.preventDefault();
      activeIndex = (activeIndex - 1 + currentHits.length) % currentHits.length;
      updateSelectionUI();
    } else if (event.key === 'Enter') {
      event.preventDefault();
      openHit(currentHits[activeIndex]);
    }
  };

  inputEl.addEventListener('input', () => {
    renderResults(inputEl.value);
  });

  backdrop.addEventListener('click', (event) => {
    if (event.target === backdrop || event.target.closest('[data-gs-close]')) {
      close();
      return;
    }
    const hitBtn = event.target.closest('[data-gs-idx]');
    if (hitBtn) {
      const idx = Number(hitBtn.dataset.gsIdx);
      openHit(currentHits[idx]);
    }
  });

  document.addEventListener('keydown', onKeyDown);

  requestAnimationFrame(() => {
    backdrop.classList.add('is-visible');
    inputEl.focus({ preventScroll: true });
  });
}
