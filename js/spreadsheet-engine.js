/**
 * Clientseitige Tabellen-Formel-Engine & SheetJS (.xlsx / .csv) Import/Export (Phase 4).
 * - Sichere Formel-Auswertung ohne eval() über Recursive-Descent-Parser:
 *   =SUMME(A1:A5), =SUM(A1:A5), =MITTELWERT(A1:A5), =AVERAGE(A1:A5)
 *   sowie Grundrechenarten (+, -, *, /, Klammern) mit Zellbezügen (z. B. =A1+B1, =A1*B1).
 * - Zirkelbezugs- und Division-durch-Null-Schutz.
 * - On-Demand-Laden von SheetJS (xlsx) via CDN für .xlsx/.csv Import & Export
 *   mit Offline-Fallback für CSV.
 */

const SHEETJS_CDN_URL = 'https://cdn.jsdelivr.net/npm/xlsx@0.18.5/dist/xlsx.full.min.js';
let sheetJsLoadPromise = null;

/**
 * Konvertiert einen 0-basierten Spaltenindex in Excel-Buchstaben (0 -> A, 25 -> Z, 26 -> AA).
 * @param {number} index
 * @returns {string}
 */
export function indexToCol(index) {
  let n = index;
  let result = '';
  while (n >= 0) {
    result = String.fromCharCode((n % 26) + 65) + result;
    n = Math.floor(n / 26) - 1;
  }
  return result;
}

/**
 * Konvertiert Excel-Spaltenbuchstaben in einen 0-basierten Index (A -> 0, AA -> 26).
 * @param {string} letters
 * @returns {number}
 */
export function colToIndex(letters) {
  const upper = String(letters || '').toUpperCase();
  let result = 0;
  for (let i = 0; i < upper.length; i += 1) {
    result = result * 26 + (upper.charCodeAt(i) - 64);
  }
  return result - 1;
}

/**
 * Parst eine Zelladresse (z. B. "B3") in { row, col } (0-basiert).
 * @param {string} ref
 * @returns {{ row: number, col: number } | null}
 */
export function parseCellRef(ref) {
  const match = /^([A-Za-z]+)(\d+)$/.exec(String(ref || '').trim());
  if (!match) return null;
  const col = colToIndex(match[1]);
  const row = Number(match[2]) - 1;
  if (col < 0 || row < 0 || !Number.isInteger(row)) return null;
  return { row, col };
}

/**
 * Formatiert eine 0-basierte Koordinate als Excel-Adresse (z. B. A1).
 * @param {number} row
 * @param {number} col
 * @returns {string}
 */
export function formatCellCoord(row, col) {
  return `${indexToCol(col)}${row + 1}`;
}

/**
 * Parst eine Zahlenzeichenkette (unterstützt deutsches Komma "7,5" und Punkt "7.5").
 * @param {unknown} raw
 * @returns {number | null}
 */
export function parseNumericCell(raw) {
  if (typeof raw === 'number') {
    return Number.isFinite(raw) ? raw : null;
  }
  const str = String(raw ?? '').trim();
  if (!str) return null;

  // Tausenderpunkte entfernen, falls deutsches Format (z. B. 1.250,50)
  let normalized = str;
  if (/^-?\d{1,3}(\.\d{3})+,\d+$/.test(normalized)) {
    normalized = normalized.replace(/\./g, '').replace(',', '.');
  } else if (/^-?\d+,\d+$/.test(normalized)) {
    normalized = normalized.replace(',', '.');
  }

  if (!/^-?(\d+(\.\d+)?|\.\d+)$/.test(normalized)) {
    return null;
  }
  const num = Number(normalized);
  return Number.isFinite(num) ? num : null;
}

/**
 * Formatiert ein numerisches Berechnungsergebnis sauber für die Anzeige.
 * @param {number} num
 * @returns {string}
 */
export function formatResultNumber(num) {
  if (!Number.isFinite(num)) return '#FEHLER!';
  const rounded = Math.round(num * 10000) / 10000;
  if (Object.is(rounded, -0)) return '0';
  return String(rounded).replace('.', ',');
}

/**
 * Prüft, ob ein Rohwert eine Formel ist.
 * @param {unknown} value
 * @returns {boolean}
 */
export function isFormulaValue(value) {
  return typeof value === 'string' && value.trim().startsWith('=');
}

/* =========================================================================
   Tokenizer & Recursive-Descent-Parser für Formeln (ohne eval)
   ========================================================================= */

function tokenizeFormula(expr) {
  const tokens = [];
  let i = 0;
  const len = expr.length;

  while (i < len) {
    const ch = expr[i];

    if (/\s/.test(ch)) {
      i += 1;
      continue;
    }

    if ('+-*/():;,'.includes(ch)) {
      tokens.push({ type: 'PUNCT', value: ch });
      i += 1;
      continue;
    }

    // Zahl (mit Punkt oder Komma als Dezimaltrennzeichen, wenn Ziffer folgt)
    if (/[0-9]/.test(ch) || (ch === '.' && i + 1 < len && /[0-9]/.test(expr[i + 1]))) {
      let start = i;
      let hasDec = ch === '.';
      i += 1;
      while (i < len) {
        const c = expr[i];
        if (/[0-9]/.test(c)) {
          i += 1;
        } else if ((c === '.' || c === ',') && !hasDec && i + 1 < len && /[0-9]/.test(expr[i + 1])) {
          // Komma innerhalb einer Zahl nur als Dezimaltrenner behandeln,
          // wenn es nicht offensichtlich Argumenttrenner zwischen zwei Zahlen ist
          hasDec = true;
          i += 1;
        } else {
          break;
        }
      }
      const rawNum = expr.slice(start, i).replace(',', '.');
      const num = Number(rawNum);
      if (!Number.isFinite(num)) {
        throw new Error('#FEHLER!');
      }
      tokens.push({ type: 'NUMBER', value: num });
      continue;
    }

    // Bezeichner (Funktionsname wie SUMME / AVERAGE oder Zellbezug wie A1 / BC12)
    if (/[A-Za-z_]/.test(ch)) {
      const start = i;
      i += 1;
      while (i < len && /[A-Za-z0-9_]/.test(expr[i])) {
        i += 1;
      }
      tokens.push({ type: 'IDENT', value: expr.slice(start, i).toUpperCase() });
      continue;
    }

    throw new Error('#FEHLER!');
  }

  return tokens;
}

/**
 * Wertet alle Zellen einer Tabelle aus und liefert sowohl Anzeigewerte als auch numerische Werte.
 * @param {string[][]} rows
 * @returns {{ displayGrid: string[][], valueGrid: Array<Array<number | string>>, errorGrid: boolean[][] }}
 */
export function evaluateSheet(rows) {
  const rowCount = rows.length;
  const colCount = rows.reduce((max, r) => Math.max(max, Array.isArray(r) ? r.length : 0), 0);

  const memo = new Map();
  const displayGrid = Array.from({ length: rowCount }, () => Array(colCount).fill(''));
  const valueGrid = Array.from({ length: rowCount }, () => Array(colCount).fill(''));
  const errorGrid = Array.from({ length: rowCount }, () => Array(colCount).fill(false));

  const getRaw = (r, c) => {
    if (r < 0 || c < 0 || r >= rowCount) return '';
    const row = rows[r];
    if (!Array.isArray(row) || c >= row.length) return '';
    return String(row[c] ?? '');
  };

  /**
   * Liefert den ausgewerteten Wert einer Zelle:
   * { kind: 'number' | 'text' | 'empty' | 'error', value: number | string }
   */
  const evalCell = (r, c, visiting) => {
    const key = `${r},${c}`;
    if (memo.has(key)) return memo.get(key);

    if (visiting.has(key)) {
      return { kind: 'error', value: '#ZIRKEL!' };
    }

    const raw = getRaw(r, c);
    const trimmed = raw.trim();

    if (!trimmed) {
      const res = { kind: 'empty', value: '' };
      memo.set(key, res);
      return res;
    }

    if (!trimmed.startsWith('=')) {
      const num = parseNumericCell(trimmed);
      const res =
        num !== null
          ? { kind: 'number', value: num, rawText: raw }
          : { kind: 'text', value: raw };
      memo.set(key, res);
      return res;
    }

    const expr = trimmed.slice(1).trim();
    if (!expr) {
      const res = { kind: 'error', value: '#FEHLER!' };
      memo.set(key, res);
      return res;
    }

    const nextVisiting = new Set(visiting);
    nextVisiting.add(key);

    let result;
    try {
      const tokens = tokenizeFormula(expr);
      const num = parseExpressionTokens(tokens, nextVisiting);
      if (!Number.isFinite(num)) {
        result = { kind: 'error', value: '#DIV/0!' };
      } else {
        result = { kind: 'number', value: num };
      }
    } catch (err) {
      const msg = err && typeof err.message === 'string' && err.message.startsWith('#')
        ? err.message
        : '#FEHLER!';
      result = { kind: 'error', value: msg };
    }

    memo.set(key, result);
    return result;
  };

  const expandRangeNumbers = (startRef, endRef, visiting) => {
    const start = parseCellRef(startRef);
    const end = parseCellRef(endRef);
    if (!start || !end) throw new Error('#BEZUG!');

    const rMin = Math.min(start.row, end.row);
    const rMax = Math.max(start.row, end.row);
    const cMin = Math.min(start.col, end.col);
    const cMax = Math.max(start.col, end.col);

    const nums = [];
    for (let r = rMin; r <= rMax; r += 1) {
      for (let c = cMin; c <= cMax; c += 1) {
        const cellRes = evalCell(r, c, visiting);
        if (cellRes.kind === 'error') throw new Error(cellRes.value);
        if (cellRes.kind === 'number') {
          nums.push(cellRes.value);
        }
      }
    }
    return nums;
  };

  const parseExpressionTokens = (tokens, visiting) => {
    let pos = 0;
    const peek = (offset = 0) => tokens[pos + offset] || null;
    const consume = () => tokens[pos++];

    const parseAddSub = () => {
      let left = parseMulDiv();
      while (peek() && peek().type === 'PUNCT' && (peek().value === '+' || peek().value === '-')) {
        const op = consume().value;
        const right = parseMulDiv();
        left = op === '+' ? left + right : left - right;
      }
      return left;
    };

    const parseMulDiv = () => {
      let left = parseUnary();
      while (peek() && peek().type === 'PUNCT' && (peek().value === '*' || peek().value === '/')) {
        const op = consume().value;
        const right = parseUnary();
        if (op === '/') {
          if (right === 0) throw new Error('#DIV/0!');
          left /= right;
        } else {
          left *= right;
        }
      }
      return left;
    };

    const parseUnary = () => {
      if (peek() && peek().type === 'PUNCT' && (peek().value === '+' || peek().value === '-')) {
        const op = consume().value;
        const val = parseUnary();
        return op === '-' ? -val : val;
      }
      return parsePrimary();
    };

    const parseFunctionCall = (fnName) => {
      // "(" wurde bereits geprüft
      consume(); // '('
      const values = [];

      if (!(peek() && peek().type === 'PUNCT' && peek().value === ')')) {
        while (true) {
          // Bereich A1:B5?
          if (
            peek() &&
            peek().type === 'IDENT' &&
            peek(1) &&
            peek(1).type === 'PUNCT' &&
            peek(1).value === ':' &&
            peek(2) &&
            peek(2).type === 'IDENT'
          ) {
            const startIdent = consume().value;
            consume(); // ':'
            const endIdent = consume().value;
            values.push(...expandRangeNumbers(startIdent, endIdent, visiting));
          } else if (
            peek() &&
            peek().type === 'IDENT' &&
            parseCellRef(peek().value) &&
            (!peek(1) || (peek(1).type === 'PUNCT' && [';', ',', ')'].includes(peek(1).value)))
          ) {
            const coord = parseCellRef(consume().value);
            const cellRes = evalCell(coord.row, coord.col, visiting);
            if (cellRes.kind === 'error') throw new Error(cellRes.value);
            if (cellRes.kind === 'number') {
              values.push(cellRes.value);
            }
          } else {
            const computed = parseAddSub();
            if (Number.isFinite(computed)) {
              values.push(computed);
            }
          }

          if (peek() && peek().type === 'PUNCT' && (peek().value === ';' || peek().value === ',')) {
            consume();
            continue;
          }
          break;
        }
      }

      if (!peek() || peek().type !== 'PUNCT' || peek().value !== ')') {
        throw new Error('#FEHLER!');
      }
      consume(); // ')'

      if (fnName === 'SUMME' || fnName === 'SUM') {
        return values.reduce((acc, v) => acc + v, 0);
      }

      if (fnName === 'MITTELWERT' || fnName === 'AVERAGE') {
        if (values.length === 0) throw new Error('#DIV/0!');
        const sum = values.reduce((acc, v) => acc + v, 0);
        return sum / values.length;
      }

      throw new Error('#NAME?');
    };

    const parsePrimary = () => {
      const tok = peek();
      if (!tok) throw new Error('#FEHLER!');

      if (tok.type === 'NUMBER') {
        consume();
        return tok.value;
      }

      if (tok.type === 'PUNCT' && tok.value === '(') {
        consume();
        const inner = parseAddSub();
        if (!peek() || peek().type !== 'PUNCT' || peek().value !== ')') {
          throw new Error('#FEHLER!');
        }
        consume();
        return inner;
      }

      if (tok.type === 'IDENT') {
        const ident = consume().value;
        if (peek() && peek().type === 'PUNCT' && peek().value === '(') {
          return parseFunctionCall(ident);
        }

        const coord = parseCellRef(ident);
        if (!coord) throw new Error('#NAME?');
        const cellRes = evalCell(coord.row, coord.col, visiting);
        if (cellRes.kind === 'error') throw new Error(cellRes.value);
        if (cellRes.kind === 'number') return cellRes.value;
        if (cellRes.kind === 'empty') return 0;
        throw new Error('#WERT!');
      }

      throw new Error('#FEHLER!');
    };

    const value = parseAddSub();
    if (pos !== tokens.length) {
      throw new Error('#FEHLER!');
    }
    return value;
  };

  for (let r = 0; r < rowCount; r += 1) {
    for (let c = 0; c < colCount; c += 1) {
      const raw = getRaw(r, c);
      const res = evalCell(r, c, new Set());
      if (res.kind === 'error') {
        displayGrid[r][c] = res.value;
        valueGrid[r][c] = res.value;
        errorGrid[r][c] = true;
      } else if (res.kind === 'number') {
        displayGrid[r][c] = isFormulaValue(raw) ? formatResultNumber(res.value) : raw;
        valueGrid[r][c] = res.value;
      } else if (res.kind === 'text') {
        displayGrid[r][c] = res.value;
        valueGrid[r][c] = res.value;
      } else {
        displayGrid[r][c] = '';
        valueGrid[r][c] = '';
      }
    }
  }

  return { displayGrid, valueGrid, errorGrid };
}

/* =========================================================================
   SheetJS (.xlsx & .csv) Import / Export
   ========================================================================= */

function loadSheetJS() {
  if (window.XLSX && typeof window.XLSX.read === 'function') {
    return Promise.resolve(window.XLSX);
  }

  if (sheetJsLoadPromise) {
    return sheetJsLoadPromise;
  }

  sheetJsLoadPromise = new Promise((resolve, reject) => {
    const existing = document.querySelector(`script[src="${SHEETJS_CDN_URL}"]`);
    if (existing) {
      existing.addEventListener('load', () => {
        if (window.XLSX) resolve(window.XLSX);
        else reject(new Error('SheetJS konnte nicht initialisiert werden.'));
      });
      existing.addEventListener('error', () => {
        sheetJsLoadPromise = null;
        reject(new Error('SheetJS konnte nicht vom CDN geladen werden.'));
      });
      return;
    }

    const script = document.createElement('script');
    script.src = SHEETJS_CDN_URL;
    script.async = true;
    script.crossOrigin = 'anonymous';

    script.onload = () => {
      if (window.XLSX && typeof window.XLSX.read === 'function') {
        resolve(window.XLSX);
      } else {
        sheetJsLoadPromise = null;
        reject(new Error('SheetJS wurde geladen, ist aber nicht verfügbar.'));
      }
    };

    script.onerror = () => {
      script.remove();
      sheetJsLoadPromise = null;
      reject(new Error('SheetJS konnte nicht vom CDN geladen werden. Bitte Internetverbindung prüfen.'));
    };

    document.head.appendChild(script);
  });

  return sheetJsLoadPromise;
}

/**
 * Normalisiert deutsche Formelnamen für den .xlsx-Export (Excel speichert intern englische Namen).
 */
function toExcelFormula(formulaWithoutEquals) {
  return String(formulaWithoutEquals || '')
    .replace(/\bSUMME\s*\(/gi, 'SUM(')
    .replace(/\bMITTELWERT\s*\(/gi, 'AVERAGE(')
    .replace(/;/g, ',');
}

/**
 * Einfacher Offline-CSV-Parser (unterstützt ; und , sowie Anführungszeichen).
 */
function parseCsvFallback(text) {
  const cleanText = String(text || '').replace(/^\uFEFF/, '');
  const firstLine = cleanText.split(/\r?\n/)[0] || '';
  const delimiter = (firstLine.match(/;/g) || []).length >= (firstLine.match(/,/g) || []).length && firstLine.includes(';')
    ? ';'
    : ',';

  const rows = [];
  let row = [];
  let cell = '';
  let inQuotes = false;

  for (let i = 0; i < cleanText.length; i += 1) {
    const ch = cleanText[i];
    if (inQuotes) {
      if (ch === '"' && cleanText[i + 1] === '"') {
        cell += '"';
        i += 1;
      } else if (ch === '"') {
        inQuotes = false;
      } else {
        cell += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === delimiter) {
      row.push(cell);
      cell = '';
    } else if (ch === '\r') {
      // skip CR
    } else if (ch === '\n') {
      row.push(cell);
      rows.push(row);
      row = [];
      cell = '';
    } else {
      cell += ch;
    }
  }
  if (cell.length > 0 || row.length > 0) {
    row.push(cell);
    rows.push(row);
  }

  return normalizeImportedGrid(rows);
}

function normalizeImportedGrid(rawRows) {
  const nonEmptyRows = rawRows.filter((r) => Array.isArray(r) && r.length > 0);
  const rowCount = Math.max(5, nonEmptyRows.length);
  const maxCols = Math.max(
    4,
    nonEmptyRows.reduce((max, r) => Math.max(max, r.length), 0)
  );

  return Array.from({ length: rowCount }, (_, rIdx) => {
    const src = nonEmptyRows[rIdx] || [];
    return Array.from({ length: maxCols }, (_, cIdx) => String(src[cIdx] ?? ''));
  });
}

/**
 * Importiert eine .xlsx- oder .csv-Datei als 2D-Zellenraster (inkl. Formeln bei .xlsx).
 * @param {File} file
 * @returns {Promise<{ title: string, rows: string[][] }>}
 */
export async function importSpreadsheetFile(file) {
  const baseTitle = file.name.replace(/\.(xlsx|xls|csv)$/i, '').trim() || 'Importierte Tabelle';
  const isCsv = /\.csv$/i.test(file.name) || file.type === 'text/csv';

  try {
    const XLSX = await loadSheetJS();
    let workbook;

    if (isCsv) {
      const text = await file.text();
      return {
        title: baseTitle,
        rows: parseCsvFallback(text)
      };
    }

    const buffer = await file.arrayBuffer();
    workbook = XLSX.read(buffer, { type: 'array' });
    const firstSheetName = workbook.SheetNames[0];
    if (!firstSheetName) {
      throw new Error('Die Datei enthält kein Tabellenblatt.');
    }

    const ws = workbook.Sheets[firstSheetName];
    const ref = ws['!ref'];
    if (!ref) {
      return { title: baseTitle, rows: normalizeImportedGrid([]) };
    }

    const range = XLSX.utils.decode_range(ref);
    const totalRows = Math.max(5, range.e.r + 1);
    const totalCols = Math.max(4, range.e.c + 1);

    const rows = Array.from({ length: totalRows }, () => Array(totalCols).fill(''));
    for (let r = range.s.r; r <= range.e.r; r += 1) {
      for (let c = range.s.c; c <= range.e.c; c += 1) {
        const addr = XLSX.utils.encode_cell({ r, c });
        const cell = ws[addr];
        if (!cell) continue;
        if (cell.f) {
          rows[r][c] = `=${cell.f}`;
        } else if (cell.v !== undefined && cell.v !== null) {
          rows[r][c] = String(cell.v);
        }
      }
    }

    return { title: baseTitle, rows };
  } catch (err) {
    if (isCsv) {
      const text = await file.text();
      return { title: baseTitle, rows: parseCsvFallback(text) };
    }
    throw err;
  }
}

function sanitizeFileSlug(title) {
  return (
    String(title || 'Tabelle')
      .trim()
      .replace(/[\\/:*?"<>|]+/g, '-')
      .replace(/\s+/g, '_') || 'Tabelle'
  );
}

/**
 * Exportiert eine eigene Tabelle als echte .xlsx-Datei via SheetJS (inkl. Formeln & berechneten Werten).
 * @param {{ title: string, rows: string[][] }} sheet
 * @returns {Promise<string>} Dateiname
 */
export async function exportSheetToXLSX(sheet) {
  const XLSX = await loadSheetJS();
  const rows = Array.isArray(sheet.rows) ? sheet.rows : [];
  const { valueGrid } = evaluateSheet(rows);

  const rowCount = rows.length;
  const colCount = rows.reduce((max, r) => Math.max(max, Array.isArray(r) ? r.length : 0), 0);

  const ws = {};
  for (let r = 0; r < rowCount; r += 1) {
    for (let c = 0; c < colCount; c += 1) {
      const raw = String(rows[r]?.[c] ?? '');
      if (!raw.trim()) continue;

      const addr = XLSX.utils.encode_cell({ r, c });
      if (isFormulaValue(raw)) {
        const computed = valueGrid[r]?.[c];
        const cellObj = {
          f: toExcelFormula(raw.trim().slice(1))
        };
        if (typeof computed === 'number' && Number.isFinite(computed)) {
          cellObj.t = 'n';
          cellObj.v = computed;
        } else {
          cellObj.t = 's';
          cellObj.v = String(computed ?? '');
        }
        ws[addr] = cellObj;
      } else {
        const num = parseNumericCell(raw);
        if (num !== null) {
          ws[addr] = { t: 'n', v: num };
        } else {
          ws[addr] = { t: 's', v: raw };
        }
      }
    }
  }

  ws['!ref'] = XLSX.utils.encode_range({
    s: { r: 0, c: 0 },
    e: { r: Math.max(0, rowCount - 1), c: Math.max(0, colCount - 1) }
  });

  const wb = XLSX.utils.book_new();
  const sheetName = String(sheet.title || 'Tabelle').slice(0, 31).replace(/[\\/*?:[\]]/g, '_') || 'Tabelle';
  XLSX.utils.book_append_sheet(wb, ws, sheetName);

  const fileName = `${sanitizeFileSlug(sheet.title)}.xlsx`;
  XLSX.writeFile(wb, fileName);
  return fileName;
}

/**
 * Exportiert eine eigene Tabelle als UTF-8-CSV (mit BOM & Semikolon für deutsches Excel).
 * @param {{ title: string, rows: string[][] }} sheet
 * @returns {string} Dateiname
 */
export function exportSheetToCSV(sheet) {
  const rows = Array.isArray(sheet.rows) ? sheet.rows : [];
  const { displayGrid } = evaluateSheet(rows);

  const escapeCsvCell = (val) => {
    const str = String(val ?? '');
    if (/[;"\r\n]/.test(str)) {
      return `"${str.replace(/"/g, '""')}"`;
    }
    return str;
  };

  const csvBody = displayGrid
    .map((row) => row.map(escapeCsvCell).join(';'))
    .join('\r\n');

  const blob = new Blob([`\uFEFF${csvBody}`], { type: 'text/csv;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const fileName = `${sanitizeFileSlug(sheet.title)}.csv`;

  const link = document.createElement('a');
  link.href = url;
  link.download = fileName;
  document.body.appendChild(link);
  link.click();
  link.remove();

  window.setTimeout(() => URL.revokeObjectURL(url), 1500);
  return fileName;
}
