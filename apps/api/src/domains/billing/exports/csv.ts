// CSV for spreadsheets: RFC 4180 quoting, UTF-8 with BOM, no formula injection.
export interface Column<Row> {
  header: string;
  /** Machine-made numbers and dates are written as they are; `text` may come from a person. */
  text?: boolean;
  value: (row: Row) => string | number | null;
}

/** Leading characters a spreadsheet may interpret as the start of a formula. */
const FORMULA_START = /^[\s\u200B-\u200F\uFEFF]*[=+\-@\t\r\n\uFF1D\uFF0B\uFF0D\uFF20]/;

export function csvCell(value: string | number | null, text: boolean): string {
  const raw = value === null ? '' : String(value);
  const safe = text && FORMULA_START.test(raw) ? `'${raw}` : raw;
  return /[",\r\n]/.test(safe) ? `"${safe.replaceAll('"', '""')}"` : safe;
}

const line = (cells: string[]) => `${cells.join(',')}\r\n`;

/** One chunk per batch, so memory use does not depend on the number of rows. */
export async function* csvChunks<Row>(
  columns: Column<Row>[],
  batches: AsyncIterable<Row[]>,
): AsyncGenerator<string> {
  yield `\uFEFF${line(columns.map((column) => column.header))}`;
  for await (const rows of batches) {
    yield rows
      .map((row) => line(columns.map((c) => csvCell(c.value(row), c.text ?? false))))
      .join('');
  }
}
