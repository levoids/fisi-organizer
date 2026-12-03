/**
 * Kopier- und PDF-Export-Funktionen für Berichtsheft-Wochen.
 * - Saubere Textformatierung für die Zwischenablage („Woche kopieren“)
 * - Clientseitiger PDF-Export via jsPDF (CDN mit On-Demand-Laden)
 */

import { formatShortDateDE, normalizeBerichtsheftStatus } from './date-utils.js';

const JSPDF_CDN_URL = 'https://cdn.jsdelivr.net/npm/jspdf@2.5.2/dist/jspdf.umd.min.js';
let jsPdfLoadPromise = null;

/**
 * Parst manuell eingegebene Stunden (unterstützt Komma und Punkt, z. B. "7,5" oder "8").
 * Leere Felder liefern null.
 * @param {string | number | null | undefined} value
 * @returns {number | null}
 */
export function parseHoursValue(value) {
  if (value === null || value === undefined) return null;
  const raw = String(value).trim();
  if (!raw) return null;
  const normalized = raw.replace(',', '.');
  const num = Number(normalized);
  if (!Number.isFinite(num) || num < 0) return null;
  return num;
}

/**
 * Formatiert eine Stundenzahl sauber im deutschen Stil (z. B. 7,5 oder 8).
 * @param {number} num
 * @returns {string}
 */
export function formatHoursDE(num) {
  if (!Number.isFinite(num)) return '0';
  const rounded = Math.round(num * 100) / 100;
  return String(rounded).replace('.', ',');
}

/**
 * Berechnet die Summe aller manuell eingetragenen Stunden einer Woche.
 * @param {Array<{ hours?: string | number }>} days
 * @returns {{ total: number, hasAnyHours: boolean }}
 */
export function calculateWeekHours(days = []) {
  let total = 0;
  let hasAnyHours = false;
  for (const day of days) {
    const parsed = parseHoursValue(day?.hours);
    if (parsed !== null) {
      total += parsed;
      hasAnyHours = true;
    }
  }
  return { total: Math.round(total * 100) / 100, hasAnyHours };
}

/**
 * Kopiert Text zuverlässig in die Zwischenablage (Clipboard API + Fallback).
 * @param {string} text
 * @returns {Promise<void>}
 */
export async function copyTextToClipboard(text) {
  if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
    try {
      await navigator.clipboard.writeText(text);
      return;
    } catch {
      // Fallback unten nutzen
    }
  }

  const textarea = document.createElement('textarea');
  textarea.value = text;
  textarea.setAttribute('readonly', '');
  textarea.style.position = 'fixed';
  textarea.style.opacity = '0';
  textarea.style.pointerEvents = 'none';
  document.body.appendChild(textarea);
  textarea.select();

  const ok = document.execCommand('copy');
  textarea.remove();

  if (!ok) {
    throw new Error('Zwischenablage konnte nicht beschrieben werden.');
  }
}

/**
 * Formatiert eine Berichtsheft-Woche sauber als Text für die Zwischenablage.
 * @param {object} week
 * @returns {string}
 */
export function formatWeekAsPlainText(week) {
  const status = normalizeBerichtsheftStatus(week.status);
  const rangeText = `${formatShortDateDE(week.startDate)} - ${formatShortDateDE(week.endDate)}`;
  const days = Array.isArray(week.days) ? week.days : [];
  const { total, hasAnyHours } = calculateWeekHours(days);

  const lines = [
    `Berichtsheft - KW ${week.week}/${week.year} (${rangeText})`,
    `Status: ${status}`,
    ''
  ];

  for (const day of days) {
    const dateLabel = day.date ? `, ${formatShortDateDE(day.date)}` : '';
    const parsedHours = parseHoursValue(day.hours);
    const hoursLabel = parsedHours !== null ? `${formatHoursDE(parsedHours)} Std.` : 'keine Stunden';
    lines.push(`${day.label}${dateLabel} | ${day.type || 'Betrieb'} | ${hoursLabel}`);

    const content = String(day.content || '').trim();
    if (content) {
      for (const contentLine of content.split(/\r?\n/)) {
        lines.push(`  ${contentLine}`);
      }
    } else {
      lines.push('  (Keine Tätigkeiten eingetragen)');
    }
    lines.push('');
  }

  lines.push(`Gesamtstunden: ${hasAnyHours ? `${formatHoursDE(total)} Std.` : '-'}`);
  return lines.join('\n').trim();
}

/**
 * Lädt jsPDF on demand vom CDN und gibt den jsPDF-Konstruktor zurück.
 * @returns {Promise<any>}
 */
function loadJsPDF() {
  if (window.jspdf && typeof window.jspdf.jsPDF === 'function') {
    return Promise.resolve(window.jspdf.jsPDF);
  }

  if (jsPdfLoadPromise) {
    return jsPdfLoadPromise;
  }

  jsPdfLoadPromise = new Promise((resolve, reject) => {
    const existing = document.querySelector(`script[src="${JSPDF_CDN_URL}"]`);
    if (existing) {
      existing.addEventListener('load', () => {
        if (window.jspdf?.jsPDF) resolve(window.jspdf.jsPDF);
        else reject(new Error('jsPDF konnte nicht initialisiert werden.'));
      });
      existing.addEventListener('error', () => {
        jsPdfLoadPromise = null;
        reject(new Error('jsPDF konnte nicht geladen werden (keine Internetverbindung?).'));
      });
      return;
    }

    const script = document.createElement('script');
    script.src = JSPDF_CDN_URL;
    script.async = true;
    script.crossOrigin = 'anonymous';

    script.onload = () => {
      if (window.jspdf && typeof window.jspdf.jsPDF === 'function') {
        resolve(window.jspdf.jsPDF);
      } else {
        jsPdfLoadPromise = null;
        reject(new Error('jsPDF-Bibliothek wurde geladen, ist aber nicht verfügbar.'));
      }
    };

    script.onerror = () => {
      script.remove();
      jsPdfLoadPromise = null;
      reject(new Error('jsPDF konnte nicht vom CDN geladen werden. Bitte Internetverbindung prüfen.'));
    };

    document.head.appendChild(script);
  });

  return jsPdfLoadPromise;
}

/**
 * Bereinigt Sonderzeichen, die in Standard-PDF-WinAnsi-Schriften Probleme bereiten könnten.
 * Deutsche Umlaute (äöüÄÖÜß) bleiben vollständig erhalten.
 * @param {string} text
 * @returns {string}
 */
function sanitizePdfText(text) {
  return String(text ?? '')
    .replace(/\u2013|\u2014/g, '-')
    .replace(/\u201c|\u201d|\u201e/g, '"')
    .replace(/\u2018|\u2019/g, "'")
    .replace(/\u2022/g, '-')
    .replace(/\u2026/g, '...');
}

/**
 * Rendert eine einzelne Berichtsheft-Woche in ein bestehendes jsPDF-Dokument (ab aktueller Seite).
 * @param {any} doc
 * @param {object} week
 */
function renderWeekIntoPdfDoc(doc, week) {
  const pageWidth = doc.internal.pageSize.getWidth();
  const pageHeight = doc.internal.pageSize.getHeight();
  const marginX = 16;
  const contentWidth = pageWidth - marginX * 2;
  const bottomLimit = pageHeight - 20;

  const status = normalizeBerichtsheftStatus(week.status);
  const rangeText = `${formatShortDateDE(week.startDate)} - ${formatShortDateDE(week.endDate)}`;
  const days = Array.isArray(week.days) ? week.days : [];
  const { total, hasAnyHours } = calculateWeekHours(days);

  let y = 18;

  const drawPageHeader = (isContinuation = false) => {
    doc.setFillColor(31, 34, 41);
    doc.roundedRect(marginX, 12, contentWidth, 20, 2.5, 2.5, 'F');

    doc.setFillColor(137, 207, 240);
    doc.rect(marginX, 12, 3, 20, 'F');

    doc.setFont('helvetica', 'bold');
    doc.setFontSize(13.5);
    doc.setTextColor(244, 248, 255);
    doc.text(
      isContinuation
        ? `Ausbildungsnachweis (Berichtsheft) - Fortsetzung`
        : 'Ausbildungsnachweis (Berichtsheft)',
      marginX + 7,
      20.5
    );

    doc.setFont('helvetica', 'normal');
    doc.setFontSize(9.5);
    doc.setTextColor(186, 224, 248);
    doc.text(
      sanitizePdfText(`KW ${week.week} / ${week.year}  |  Zeitraum: ${rangeText}  |  Status: ${status}`),
      marginX + 7,
      27.5
    );

    y = 38;
  };

  const ensureSpace = (neededHeight) => {
    if (y + neededHeight > bottomLimit) {
      doc.addPage();
      drawPageHeader(true);
    }
  };

  drawPageHeader(false);

  // Kompakte Metazeile
  doc.setDrawColor(210, 216, 225);
  doc.setFillColor(246, 248, 252);
  doc.roundedRect(marginX, y, contentWidth, 12, 2, 2, 'FD');

  doc.setFont('helvetica', 'bold');
  doc.setFontSize(9);
  doc.setTextColor(55, 65, 81);
  doc.text(`Kalenderwoche: KW ${week.week}/${week.year}`, marginX + 4, y + 7.5);
  doc.text(sanitizePdfText(`Zeitraum: ${rangeText}`), marginX + 54, y + 7.5);
  doc.text(
    `Gesamtstunden: ${hasAnyHours ? `${formatHoursDE(total)} Std.` : '-'}`,
    pageWidth - marginX - 4,
    y + 7.5,
    { align: 'right' }
  );

  y += 17;

  // Tagesblöcke
  for (const day of days) {
    const parsedHours = parseHoursValue(day.hours);
    const hoursLabel = parsedHours !== null ? `${formatHoursDE(parsedHours)} Std.` : '-';
    const dayHeader = sanitizePdfText(
      `${day.label}${day.date ? `, ${formatShortDateDE(day.date)}` : ''}`
    );
    const typeLabel = sanitizePdfText(day.type || 'Betrieb');

    const rawBody = String(day.content || '').trim() || 'Keine Tätigkeiten eingetragen.';
    const wrappedLines = doc.splitTextToSize(sanitizePdfText(rawBody), contentWidth - 8);
    const lineHeight = 4.8;
    const headerHeight = 8;
    const bodyPaddingTop = 5.5;
    const bodyPaddingBottom = 4.5;
    const blockHeight = headerHeight + bodyPaddingTop + wrappedLines.length * lineHeight + bodyPaddingBottom;

    ensureSpace(Math.min(blockHeight, 55));

    if (y + blockHeight > bottomLimit) {
      doc.setFillColor(235, 241, 248);
      doc.setDrawColor(198, 208, 220);
      doc.rect(marginX, y, contentWidth, headerHeight, 'FD');

      doc.setFont('helvetica', 'bold');
      doc.setFontSize(9.5);
      doc.setTextColor(31, 34, 41);
      doc.text(dayHeader, marginX + 3.5, y + 5.4);
      doc.setFont('helvetica', 'normal');
      doc.setTextColor(55, 92, 130);
      doc.text(`Typ: ${typeLabel}`, marginX + 78, y + 5.4);
      doc.setFont('helvetica', 'bold');
      doc.setTextColor(31, 34, 41);
      doc.text(`Stunden: ${hoursLabel}`, pageWidth - marginX - 3.5, y + 5.4, { align: 'right' });

      y += headerHeight + 5;
      doc.setFont('helvetica', 'normal');
      doc.setFontSize(9.5);
      doc.setTextColor(38, 43, 52);

      for (const line of wrappedLines) {
        ensureSpace(lineHeight + 2);
        doc.text(line, marginX + 3.5, y);
        y += lineHeight;
      }
      y += 5;
      continue;
    }

    doc.setDrawColor(205, 212, 222);
    doc.setFillColor(255, 255, 255);
    doc.roundedRect(marginX, y, contentWidth, blockHeight, 2, 2, 'FD');

    doc.setFillColor(236, 243, 250);
    doc.roundedRect(marginX, y, contentWidth, headerHeight, 2, 2, 'F');
    doc.setDrawColor(205, 212, 222);
    doc.line(marginX, y + headerHeight, marginX + contentWidth, y + headerHeight);

    doc.setFont('helvetica', 'bold');
    doc.setFontSize(9.5);
    doc.setTextColor(31, 34, 41);
    doc.text(dayHeader, marginX + 3.5, y + 5.4);

    doc.setFont('helvetica', 'normal');
    doc.setFontSize(9);
    doc.setTextColor(42, 110, 166);
    doc.text(`Typ: ${typeLabel}`, marginX + 78, y + 5.4);

    doc.setFont('helvetica', 'bold');
    doc.setTextColor(31, 34, 41);
    doc.text(`Stunden: ${hoursLabel}`, pageWidth - marginX - 3.5, y + 5.4, { align: 'right' });

    doc.setFont('helvetica', 'normal');
    doc.setFontSize(9.5);
    doc.setTextColor(38, 43, 52);
    doc.text(wrappedLines, marginX + 4, y + headerHeight + bodyPaddingTop);

    y += blockHeight + 4;
  }

  // Unterschriftenblock
  ensureSpace(26);
  y += 6;
  const sigWidth = (contentWidth - 14) / 2;

  doc.setDrawColor(145, 154, 168);
  doc.line(marginX, y + 12, marginX + sigWidth, y + 12);
  doc.line(marginX + sigWidth + 14, y + 12, pageWidth - marginX, y + 12);

  doc.setFont('helvetica', 'normal');
  doc.setFontSize(8.5);
  doc.setTextColor(95, 105, 120);
  doc.text('Datum, Unterschrift Auszubildende(r)', marginX, y + 17);
  doc.text('Datum, Unterschrift Ausbilder(in)', marginX + sigWidth + 14, y + 17);
}

/**
 * Erzeugt ein druckfertiges A4-PDF für die ausgewählte Berichtsheft-Woche via jsPDF.
 * @param {object} week
 * @returns {Promise<string>} Dateiname des erzeugten PDFs
 */
export async function exportWeekToPDF(week) {
  const JsPDF = await loadJsPDF();
  const doc = new JsPDF({
    orientation: 'portrait',
    unit: 'mm',
    format: 'a4'
  });

  renderWeekIntoPdfDoc(doc, week);

  const pageWidth = doc.internal.pageSize.getWidth();
  const pageHeight = doc.internal.pageSize.getHeight();
  const marginX = 16;
  const totalPages = doc.getNumberOfPages();
  for (let p = 1; p <= totalPages; p += 1) {
    doc.setPage(p);
    doc.setFont('helvetica', 'normal');
    doc.setFontSize(8);
    doc.setTextColor(135, 145, 160);
    doc.text(`FISI-Organizer  |  KW ${week.week}/${week.year}`, marginX, pageHeight - 8);
    doc.text(`Seite ${p} von ${totalPages}`, pageWidth - marginX, pageHeight - 8, {
      align: 'right'
    });
  }

  const fileName = `Berichtsheft-KW${String(week.week).padStart(2, '0')}-${week.year}.pdf`;
  doc.save(fileName);
  return fileName;
}

/**
 * Exportiert mehrere Berichtsheft-Wochen chronologisch sortiert als eine gemeinsame Sammel-PDF.
 * @param {object[]} weeks
 * @returns {Promise<string>} Dateiname des erzeugten Sammel-PDFs
 */
export async function exportWeeksBatchToPDF(weeks) {
  if (!Array.isArray(weeks) || weeks.length === 0) {
    throw new Error('Bitte mindestens eine Woche für den Sammel-Export auswählen.');
  }

  const sorted = [...weeks].sort((a, b) =>
    String(a.startDate || '').localeCompare(String(b.startDate || ''))
  );

  const JsPDF = await loadJsPDF();
  const doc = new JsPDF({
    orientation: 'portrait',
    unit: 'mm',
    format: 'a4'
  });

  sorted.forEach((week, idx) => {
    if (idx > 0) doc.addPage();
    renderWeekIntoPdfDoc(doc, week);
  });

  const pageWidth = doc.internal.pageSize.getWidth();
  const pageHeight = doc.internal.pageSize.getHeight();
  const marginX = 16;
  const first = sorted[0];
  const last = sorted[sorted.length - 1];
  const rangeLabel =
    sorted.length === 1
      ? `KW ${first.week}/${first.year}`
      : `KW ${first.week}/${first.year} bis KW ${last.week}/${last.year}`;

  const totalPages = doc.getNumberOfPages();
  for (let p = 1; p <= totalPages; p += 1) {
    doc.setPage(p);
    doc.setFont('helvetica', 'normal');
    doc.setFontSize(8);
    doc.setTextColor(135, 145, 160);
    doc.text(
      sanitizePdfText(`FISI-Organizer  |  Sammel-Export (${rangeLabel})`),
      marginX,
      pageHeight - 8
    );
    doc.text(`Seite ${p} von ${totalPages}`, pageWidth - marginX, pageHeight - 8, {
      align: 'right'
    });
  }

  const fileName =
    sorted.length === 1
      ? `Berichtsheft-KW${String(first.week).padStart(2, '0')}-${first.year}.pdf`
      : `Berichtsheft-Sammel-KW${String(first.week).padStart(2, '0')}-${first.year}_bis_KW${String(last.week).padStart(2, '0')}-${last.year}.pdf`;
  doc.save(fileName);
  return fileName;
}
