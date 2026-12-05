/**
 * Kompakte Notenübersicht für die Berufsschule (Klausuren & Tests pro Lernfeld/Fach).
 * - Persistent in IndexedDB (settings-Store unter 'schoolGrades')
 * - Automatisch im Google-Drive-Live-Sync & JSON-Backup enthalten
 * - Gewichteter Durchschnitt pro Fach sowie Gesamtschnitt
 */

import { getSetting, setSetting } from './db.js';
import { formatShortDateDE, pluralizeDE } from './date-utils.js';
import { ICONS, escapeHtml, showToast } from './ui.js';

export const GRADES_SETTING_KEY = 'schoolGrades';

const GRADE_SUBJECT_PRESETS = Object.freeze([
  'Lernfeld 1',
  'Lernfeld 2',
  'Lernfeld 3',
  'Lernfeld 4',
  'Lernfeld 5',
  'Lernfeld 6',
  'Lernfeld 7',
  'Lernfeld 8',
  'Lernfeld 9',
  'Lernfeld 10',
  'Lernfeld 11',
  'Lernfeld 12',
  'WiSo',
  'Englisch',
  'Deutsch',
  'Sport'
]);

function normalizeGradeList(raw) {
  if (!Array.isArray(raw)) return [];
  return raw
    .filter((g) => g && typeof g.subject === 'string' && g.subject.trim() && Number.isFinite(Number(g.grade)))
    .map((g) => ({
      id: typeof g.id === 'string' && g.id ? g.id : `gr_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
      subject: g.subject.trim(),
      title: typeof g.title === 'string' ? g.title.trim() : '',
      grade: Math.max(1, Math.min(6, Math.round(Number(g.grade) * 10) / 10)),
      weight: Math.max(1, Math.min(4, Math.round(Number(g.weight) || 1))),
      date: typeof g.date === 'string' ? g.date.trim() : ''
    }));
}

export async function loadSchoolGrades() {
  try {
    const raw = await getSetting(GRADES_SETTING_KEY, []);
    return normalizeGradeList(raw);
  } catch {
    return [];
  }
}

export function formatGradeDE(num) {
  if (!Number.isFinite(num)) return '–';
  return num.toFixed(2).replace(/0$/, '').replace('.', ',');
}

export function calculateWeightedAverage(grades) {
  if (!Array.isArray(grades) || grades.length === 0) return null;
  let weightedSum = 0;
  let totalWeight = 0;
  for (const g of grades) {
    const w = Number(g.weight) || 1;
    weightedSum += Number(g.grade) * w;
    totalWeight += w;
  }
  return totalWeight > 0 ? weightedSum / totalWeight : null;
}

export function getGradeTone(grade) {
  if (grade <= 2.4) return 'good';
  if (grade <= 4.0) return 'mid';
  return 'bad';
}

/**
 * Öffnet das interaktive Notenübersicht-Modal für die Berufsschule.
 * @param {{ onChanged?: () => void }} [options]
 */
export async function openGradesModal({ onChanged = null } = {}) {
  const root = document.getElementById('modal-root');
  if (!root) return;

  const previouslyFocused = document.activeElement;
  let grades = await loadSchoolGrades();

  const backdrop = document.createElement('div');
  backdrop.className = 'modal-backdrop';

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

  const onKeyDown = (ev) => {
    if (ev.key === 'Escape') {
      ev.preventDefault();
      close();
    }
  };

  const render = () => {
    // Nach Fach gruppieren
    const bySubject = new Map();
    for (const g of grades) {
      if (!bySubject.has(g.subject)) bySubject.set(g.subject, []);
      bySubject.get(g.subject).push(g);
    }
    const sortedSubjects = [...bySubject.keys()].sort((a, b) => a.localeCompare(b, 'de', { numeric: true }));

    // Gesamtschnitt aus den Fächerschnitten (Zeugnislogik)
    const subjectAverages = sortedSubjects
      .map((subj) => calculateWeightedAverage(bySubject.get(subj)))
      .filter((avg) => avg !== null);
    const overallAvg =
      subjectAverages.length > 0
        ? subjectAverages.reduce((sum, a) => sum + a, 0) / subjectAverages.length
        : null;

    const groupsHtml =
      sortedSubjects.length === 0
        ? `
          <div class="empty-state" style="padding: 1.5rem 1rem;">
            <p class="empty-state__desc">
              Noch keine Noten eingetragen. Trage oben deine erste Klausur oder einen Test ein.
            </p>
          </div>
        `
        : sortedSubjects
            .map((subj) => {
              const items = bySubject.get(subj);
              const avg = calculateWeightedAverage(items);
              const avgTone = avg !== null ? getGradeTone(avg) : 'mid';
              return `
                <section class="grade-group">
                  <div class="grade-group__header">
                    <h3 class="grade-group__title">${escapeHtml(subj)}</h3>
                    <span class="grade-pill grade-pill--${avgTone}">Ø ${escapeHtml(formatGradeDE(avg))}</span>
                  </div>
                  <div class="grade-group__rows">
                    ${items
                      .map(
                        (g) => `
                          <div class="grade-row">
                            <div class="grade-row__main">
                              <span class="grade-row__title">${escapeHtml(g.title || 'Leistungsnachweis')}</span>
                              <span class="grade-row__meta">
                                ${g.weight > 1 ? `${g.weight}× gewichtet` : 'Einfach'}
                                ${g.date ? ` · ${escapeHtml(formatShortDateDE(g.date))}` : ''}
                              </span>
                            </div>
                            <div class="grade-row__right">
                              <span class="grade-pill grade-pill--${getGradeTone(g.grade)}">${escapeHtml(formatGradeDE(g.grade))}</span>
                              <button
                                type="button"
                                class="vacation-panel__close"
                                data-remove-grade="${escapeHtml(g.id)}"
                                aria-label="Note entfernen"
                                title="Entfernen"
                              >×</button>
                            </div>
                          </div>
                        `
                      )
                      .join('')}
                  </div>
                </section>
              `;
            })
            .join('');

    backdrop.innerHTML = `
      <div class="modal-dialog modal-dialog--grades" role="dialog" aria-modal="true" aria-labelledby="grades-modal-title">
        <div class="preview-modal__header">
          <div class="preview-modal__meta">
            <h2 id="grades-modal-title" class="modal-dialog__title">Notenübersicht · Berufsschule</h2>
            <p class="preview-modal__subtitle">
              ${
                overallAvg !== null
                  ? `Gesamtschnitt: Ø ${escapeHtml(formatGradeDE(overallAvg))} · ${pluralizeDE(grades.length, 'Note', 'Noten')} in ${pluralizeDE(sortedSubjects.length, 'Fach', 'Fächern')}`
                  : 'Klausuren & Tests pro Lernfeld – mit automatischem Durchschnitt.'
              }
            </p>
          </div>
          <button type="button" class="btn btn--ghost btn--sm" data-grades-close>Schließen</button>
        </div>

        <form class="grades-add-form" id="form-add-grade">
          <div class="grades-add-form__grid">
            <div class="form-field vacation-panel__field">
              <label class="form-label" for="gr-subject">Fach / Lernfeld</label>
              <input
                type="text"
                id="gr-subject"
                class="form-control form-control--sm"
                list="gr-subject-presets"
                placeholder="z. B. Lernfeld 5"
                required
                autocomplete="off"
              >
              <datalist id="gr-subject-presets">
                ${GRADE_SUBJECT_PRESETS.map((s) => `<option value="${escapeHtml(s)}"></option>`).join('')}
              </datalist>
            </div>
            <div class="form-field vacation-panel__field">
              <label class="form-label" for="gr-title">Bezeichnung</label>
              <input
                type="text"
                id="gr-title"
                class="form-control form-control--sm"
                placeholder="z. B. 1. Klausur"
                autocomplete="off"
              >
            </div>
            <div class="form-field vacation-panel__field">
              <label class="form-label" for="gr-value">Note (1–6)</label>
              <input
                type="text"
                inputmode="decimal"
                id="gr-value"
                class="form-control form-control--sm"
                placeholder="z. B. 1,7"
                required
                autocomplete="off"
              >
            </div>
            <div class="form-field vacation-panel__field">
              <label class="form-label" for="gr-weight">Gewichtung</label>
              <select id="gr-weight" class="form-control form-control--sm">
                <option value="1">1× (Test)</option>
                <option value="2">2× (Klausur)</option>
              </select>
            </div>
            <div class="vacation-panel__submit">
              <button type="submit" class="btn btn--primary btn--sm">${ICONS.plus}<span>Hinzufügen</span></button>
            </div>
          </div>
        </form>

        <div class="grades-body">
          ${groupsHtml}
        </div>
      </div>
    `;

    const addForm = backdrop.querySelector('#form-add-grade');
    if (addForm) {
      addForm.addEventListener('submit', async (ev) => {
        ev.preventDefault();
        const subject = backdrop.querySelector('#gr-subject')?.value.trim() || '';
        const title = backdrop.querySelector('#gr-title')?.value.trim() || '';
        const rawGrade = String(backdrop.querySelector('#gr-value')?.value || '').trim().replace(',', '.');
        const weight = Number(backdrop.querySelector('#gr-weight')?.value) || 1;
        const parsedGrade = Number(rawGrade);

        if (!subject) {
          showToast('Bitte ein Fach oder Lernfeld angeben.', { tone: 'warning' });
          return;
        }
        if (!Number.isFinite(parsedGrade) || parsedGrade < 1 || parsedGrade > 6) {
          showToast('Bitte eine gültige Note zwischen 1,0 und 6,0 eingeben.', { tone: 'warning' });
          return;
        }

        const today = new Date();
        const todayIso = `${today.getFullYear()}-${String(today.getMonth() + 1).padStart(2, '0')}-${String(today.getDate()).padStart(2, '0')}`;

        grades = normalizeGradeList([
          ...grades,
          {
            id: `gr_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
            subject,
            title,
            grade: parsedGrade,
            weight,
            date: todayIso
          }
        ]);
        await setSetting(GRADES_SETTING_KEY, grades);
        render();
        showToast(`Note ${formatGradeDE(parsedGrade)} in ${subject} gespeichert.`, { tone: 'success' });
        if (typeof onChanged === 'function') onChanged();
      });
    }
  };

  render();
  root.innerHTML = '';
  root.appendChild(backdrop);
  document.addEventListener('keydown', onKeyDown);

  backdrop.addEventListener('click', async (ev) => {
    if (ev.target === backdrop || ev.target.closest('[data-grades-close]')) {
      close();
      return;
    }

    const rmBtn = ev.target.closest('[data-remove-grade]');
    if (rmBtn) {
      const id = rmBtn.dataset.removeGrade;
      grades = grades.filter((g) => g.id !== id);
      await setSetting(GRADES_SETTING_KEY, grades);
      render();
      showToast('Note entfernt.', { tone: 'info' });
      if (typeof onChanged === 'function') onChanged();
    }
  });

  requestAnimationFrame(() => backdrop.classList.add('is-visible'));
}
