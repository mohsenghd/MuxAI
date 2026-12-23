// CSV reading and writing (RFC 4180, comma, UTF-8 with an optional BOM). Pure.
import { AppError } from '@muxai/contracts';

export interface CsvRow {
  /** 1-based line on which the row starts. */
  line: number;
  cells: string[];
}

export function parseCsv(text: string): CsvRow[] {
  const invalid = (line: number) =>
    AppError.badRequest('CSV_INVALID', 'The file is not valid CSV.', { line });
  const source = text.replace(/^\uFEFF/, '');
  const rows: CsvRow[] = [];
  let cells: string[] = [];
  let start = 1;
  let line = 1;
  let at = 0;
  while (at < source.length) {
    let cell = '';
    if (source[at] === '"') {
      const opened = line;
      for (at += 1; ; at += 1) {
        const char = source[at];
        if (char === undefined) throw invalid(opened);
        if (char === '"') {
          if (source[at + 1] !== '"') break;
          at += 1;
        }
        if (char === '\n') line += 1;
        cell += char;
      }
      at += 1;
      if (at < source.length && !/[,\r\n]/.test(source[at] as string)) throw invalid(line);
    } else {
      const from = at;
      while (at < source.length && !/[,\r\n]/.test(source[at] as string)) at += 1;
      cell = source.slice(from, at);
      if (cell.includes('"')) throw invalid(line);
    }
    cells.push(cell);
    if (source[at] === ',') {
      at += 1;
      if (at < source.length) continue;
      cells.push(''); // the file ends right after a comma
    }
    if (source[at] === '\r') at += source[at + 1] === '\n' ? 2 : 1;
    else if (source[at] === '\n') at += 1;
    line += 1;
    if (cells.some((value) => value.trim() !== '')) rows.push({ line: start, cells });
    cells = [];
    start = line;
  }
  return rows;
}

/** Leading characters a spreadsheet may take for the start of a formula. */
const FORMULA_START = /^[\s\u200B-\u200F\uFEFF]*[=+\-@\t\r\n\uFF1D\uFF0B\uFF0D\uFF20]/;

export function writeCsv(rows: (string | null)[][]): string {
  const cell = (value: string | null) => {
    const text = value ?? '';
    const safe = FORMULA_START.test(text) ? `'${text}` : text;
    return /[",\r\n]/.test(safe) ? `"${safe.replaceAll('"', '""')}"` : safe;
  };
  return `\uFEFF${rows.map((row) => `${row.map(cell).join(',')}\r\n`).join('')}`;
}

/** Undoes the protection writeCsv adds, so an exported value reads back unchanged. */
export const readCell = (value: string): string =>
  (value.startsWith("'") && FORMULA_START.test(value.slice(1)) ? value.slice(1) : value).trim();
