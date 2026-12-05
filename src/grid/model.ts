import { CHANGE_COLUMNS } from '../data/types';
import { markdownCell, markdownHead, markdownRow, nullCell } from '../export/markdown';
import type { MarkdownNull } from '../export/markdown';
import { count, formatDuration, groupedPlural } from '../shell/numbers';
import { collator } from '../order';
import type { GridColumn, GridData, GridValue, RowKind, TableRef } from '../data/types';

type Row = readonly GridValue[];

interface SortSpec {
  readonly column: number;
  readonly direction: 'asc' | 'desc';
}

interface CellText {
  readonly text: string;
  readonly isNull: boolean;
}

/** Nested values normally arrive as JSON text; anything else in such a column is serialised as JSON. */
export function cellText(value: GridValue, kind: GridColumn['kind']): CellText {
  if (value === null) {
    return { text: 'NULL', isNull: true };
  }
  return {
    text: kind === 'nested' && typeof value !== 'string' ? JSON.stringify(value) : String(value),
    isNull: false,
  };
}

/**
 * The exact text of one cell, for Copy cell: NULL becomes an empty field. Copy cell pastes a single value into SQL or
 * text, so it is never neutralised; Copy row and Copy all neutralise text cells (see `toTsv`).
 */
export function cellCopyText(value: GridValue, kind: GridColumn['kind']): string {
  return value === null ? '' : cellText(value, kind).text;
}

// Browsers choke on megabytes of text in a cell.
const MAX_CELL_CHARS = 2000;
/** The longest tooltip of a text that the grid cuts. */
export const TOOLTIP_CHARS = 1000;
// A screen reader says this for a real NULL, so it differs from the text "NULL".
const NULL_LABEL = 'no value (SQL NULL)';
/** The status line says this when Ctrl+C or Copy cell finds a NULL: the clipboard is left alone. */
export const NULL_NOT_COPIED = 'NULL: nothing copied';

interface CellDisplay {
  readonly text: string;
  readonly isNull: boolean;
  /** The accessible name that replaces the text, empty for none. */
  readonly label: string;
}

/** Cuts to `max` characters with an ellipsis, without splitting a surrogate pair; the results page uses it too. */
export function clip(text: string, max: number): string {
  if (text.length <= max) {
    return text;
  }
  const end = (text.charCodeAt(max - 1) & 0xfc00) === 0xd800 ? max - 1 : max;
  return `${text.slice(0, end)}…`;
}

/** Like `clip`, but at most `max` characters in all, the ellipsis included: for the plans and profiles. */
export function clipTo(text: string, max: number): string {
  return text.length <= max ? text : clip(text, max - 1);
}

/**
 * What the grid draws for one cell. Copy, export, sort and filter use the full value, not this. A cell that is too narrow
 * for its text cuts it with an ellipsis and shows it, up to `TOOLTIP_CHARS`, as a tooltip.
 */
export function cellDisplay(value: GridValue, kind: GridColumn['kind']): CellDisplay {
  const { text, isNull } = cellText(value, kind);
  return { text: clip(text, MAX_CELL_CHARS), isNull, label: isNull ? NULL_LABEL : '' };
}

type RowMarks = Readonly<Record<RowKind, { readonly mark: string; readonly label: string }>>;

export const ROW_MARKS: RowMarks = {
  insert: { mark: '+', label: 'Inserted row' },
  delete: { mark: '−', label: 'Deleted row' },
  'update-before': { mark: '←', label: 'Updated row, before the change' },
  'update-after': { mark: '→', label: 'Updated row, after the change' },
};

// Data Compare sees the rows from Script as Update, which makes the target like the source.
const COMPARE_MARKS: RowMarks = {
  insert: { mark: '+', label: 'Only in the source: Script as Update inserts it into the target' },
  delete: { mark: '−', label: 'Only in the target: Script as Update deletes it' },
  'update-before': { mark: '←', label: 'Differs: the row in the target' },
  'update-after': { mark: '→', label: 'Differs: the row in the source' },
};

/** The words of a change grid: the marks of the rows, the tooltip of a changed cell, the title of the mark column. */
export function changeWording(mode: GridData['rowMode']): {
  readonly marks: RowMarks;
  readonly changed: string;
  readonly column: string;
} {
  return mode === 'compare'
    ? { marks: COMPARE_MARKS, changed: 'Differs between the target and the source', column: 'Difference' }
    : { marks: ROW_MARKS, changed: 'Changed by the update', column: 'Kind of the change' };
}

/** The columns of an update pair that differ, without `snapshot_id`, `rowid` and `change_type`. */
export function changedColumns(
  rows: readonly Row[],
  kinds: readonly RowKind[],
  index: number,
): ReadonlySet<number> {
  const kind = kinds[index];
  const other = kind === 'update-before' ? index + 1 : kind === 'update-after' ? index - 1 : -1;
  const [before, after] = kind === 'update-after' ? [rows[other], rows[index]] : [rows[index], rows[other]];
  if (!before || !after) {
    return new Set();
  }
  return new Set(
    before.flatMap((value, column) => (column >= CHANGE_COLUMNS && value !== after[column] ? [column] : [])),
  );
}

/** Header click: ascending, then descending, then the original order. */
export function nextSort(current: SortSpec | undefined, column: number): SortSpec | undefined {
  if (current?.column !== column) {
    return { column, direction: 'asc' };
  }
  return current.direction === 'asc' ? { column, direction: 'desc' } : undefined;
}

/** Stable. NULL comes last in both directions. */
export function sortRows(
  rows: readonly Row[],
  columns: readonly GridColumn[],
  sort: SortSpec | undefined,
): readonly Row[] {
  const column = sort && columns[sort.column];
  if (!sort || !column) {
    return rows;
  }
  const sign = sort.direction === 'asc' ? 1 : -1;
  // The key of each row is made once: a comparison parses nothing, and n log n of them would parse each value many times.
  const keyed = rows.map((row) => {
    const value = row[sort.column] ?? null;
    return { row, key: value === null ? null : sortKey(value, column.kind) };
  });
  return keyed
    .sort((a, b) => {
      if (a.key === null || b.key === null) {
        return a.key === b.key ? 0 : a.key === null ? 1 : -1;
      }
      return sign * compareKeys(a.key, b.key);
    })
    .map(({ row }) => row);
}

/** What a cell is compared by; all keys of one column have the same kind. */
type SortKey =
  | { readonly kind: 'number'; readonly decimal: Decimal | undefined; readonly double: number }
  | { readonly kind: 'boolean'; readonly flag: number }
  | { readonly kind: 'text'; readonly text: string };

function sortKey(value: Exclude<GridValue, null>, kind: GridColumn['kind']): SortKey {
  switch (kind) {
    case 'number':
      return { kind: 'number', decimal: parseDecimal(String(value)), double: Number(value) };
    case 'boolean':
      return { kind: 'boolean', flag: Number(value) };
    default:
      return { kind: 'text', text: cellText(value, kind).text };
  }
}

function compareKeys(a: SortKey, b: SortKey): number {
  if (a.kind === 'number' && b.kind === 'number') return compareNumbers(a, b);
  if (a.kind === 'boolean' && b.kind === 'boolean') return a.flag - b.flag;
  return a.kind === 'text' && b.kind === 'text' ? collator.compare(a.text, b.text) : 0;
}

interface Decimal {
  readonly negative: boolean;
  readonly integer: string;
  readonly fraction: string;
}

const PLAIN_DECIMAL = /^([+-]?)(\d+)(?:\.(\d*))?$/;

function parseDecimal(value: string): Decimal | undefined {
  const match = PLAIN_DECIMAL.exec(value);
  if (!match) {
    return undefined;
  }
  const integer = (match[2] ?? '').replace(/^0+(?=\d)/, '');
  const fraction = (match[3] ?? '').replace(/0+$/, '');
  return { negative: match[1] === '-' && (integer !== '0' || fraction !== ''), integer, fraction };
}

// BIGINT, HUGEINT and DECIMAL arrive as strings beyond double precision: compare digit by digit.
function compareNumbers(
  a: { readonly decimal: Decimal | undefined; readonly double: number },
  b: { readonly decimal: Decimal | undefined; readonly double: number },
): number {
  const x = a.decimal;
  const y = b.decimal;
  if (x && y) {
    if (x.negative !== y.negative) {
      return x.negative ? -1 : 1;
    }
    const magnitude = compareMagnitude(x, y);
    return x.negative ? -magnitude : magnitude;
  }
  // Exponent notation, Infinity, NaN: fall back to doubles, with NaN after everything else.
  const p = a.double;
  const q = b.double;
  if (Number.isNaN(p) || Number.isNaN(q)) {
    return Number(Number.isNaN(p)) - Number(Number.isNaN(q));
  }
  return p < q ? -1 : p > q ? 1 : 0;
}

function compareMagnitude(x: Decimal, y: Decimal): number {
  if (x.integer.length !== y.integer.length) {
    return x.integer.length < y.integer.length ? -1 : 1;
  }
  // Trailing zeros are stripped, so a fraction that is a prefix of another is the smaller one.
  const p = x.integer + x.fraction;
  const q = y.integer + y.fraction;
  return p < q ? -1 : p > q ? 1 : 0;
}

/**
 * One filter per column, combined with AND: a case-insensitive substring of the shown text; `=text` exactly that text (a
 * number also by its value: `=2.0` finds 2); in a column of numbers, dates or times a range such as `>10 <=20` or
 * `>="2026-01-01 00:00:00"`; `NULL`/`!NULL` match NULL cells.
 */
export function filterRows(
  rows: readonly Row[],
  columns: readonly GridColumn[],
  filters: readonly string[],
): readonly Row[] {
  const tests = columns.flatMap((column, index) => {
    const test = cellTest(filters[index] ?? '', column);
    return test ? [{ index, test }] : [];
  });
  return tests.length === 0
    ? rows
    : rows.filter((row) => tests.every(({ index, test }) => test(row[index] ?? null)));
}

// A range: one or more comparisons, each an operator and a value, the value in double quotes when it has a space.
const RANGE = /^\s*(?:(?:>=|<=|>|<)\s*(?:"[^"]*"|[^\s"<>=]+)\s*)+$/;
const COMPARISON = /(>=|<=|>|<)\s*(?:"([^"]*)"|([^\s"<>=]+))/g;
// The types whose shown text orders as their values: dates and moments as ISO text, times of day as hh:mm:ss.
const ORDERED_TEXT = /^(DATE|TIME|TIMESTAMP(_S|_MS|_NS)?|TIMESTAMP WITH TIME ZONE|TIMESTAMPTZ)$/;

/**
 * The test of a range in a column of numbers (compared as numbers) or of dates and times (compared as their text);
 * undefined for another column or another filter, which is then a substring.
 */
function rangeTest(filter: string, column: GridColumn): ((value: GridValue) => boolean) | undefined {
  const numeric = column.kind === 'number';
  if ((!numeric && !ORDERED_TEXT.test(column.type)) || !RANGE.test(filter)) return undefined;
  const limits = [...filter.matchAll(COMPARISON)].map(([, operator = '', inQuotes, bare]) => ({
    operator,
    bound: inQuotes ?? bare ?? '',
  }));
  if (numeric && limits.some(({ bound }) => !Number.isFinite(Number(bound)))) return undefined;
  const order = (value: GridValue, bound: string): number => {
    if (numeric) return Number(value) - Number(bound);
    const text = cellText(value, column.kind).text;
    return text < bound ? -1 : text > bound ? 1 : 0;
  };
  const holds = (difference: number, operator: string): boolean =>
    operator === '>'
      ? difference > 0
      : operator === '>='
        ? difference >= 0
        : operator === '<'
          ? difference < 0
          : difference <= 0;
  return (value) =>
    value !== null && limits.every(({ operator, bound }) => holds(order(value, bound), operator));
}

function cellTest(filter: string, column: GridColumn): ((value: GridValue) => boolean) | undefined {
  const { kind } = column;
  const keyword = filter.trim().toUpperCase();
  if (keyword === 'NULL') {
    return (value) => value === null;
  }
  if (keyword === '!NULL') {
    return (value) => value !== null;
  }
  if (filter === '') {
    return undefined;
  }
  if (filter.startsWith('=')) {
    // Exactly the text after the `=`, as a click on a value of the statistics sets it; DuckDB writes `2.0` where the
    // grid shows the DOUBLE as `2`, so a number also matches by its value.
    const exact = filter.slice(1);
    const wanted = kind === 'number' && exact.trim() !== '' ? Number(exact) : Number.NaN;
    return (value) =>
      value !== null &&
      (cellText(value, kind).text === exact || (!Number.isNaN(wanted) && Number(value) === wanted));
  }
  const range = rangeTest(filter, column);
  if (range) return range;
  const needle = filter.toLowerCase();
  return (value) => value !== null && cellText(value, kind).text.toLowerCase().includes(needle);
}

/** The filter that finds exactly a value of the statistics: `=text`; a value that was cut, by its start. */
export function valueFilter(value: string, cut = false): string {
  return cut ? value.replace(/…$/, '') : `=${value}`;
}

/** A bound of a range as a filter writes it: in double quotes when it has a space. */
const boundText = (bound: string): string => (/\s/.test(bound) ? `"${bound}"` : bound);

/**
 * The filter of a bar of a histogram: the values above the bound of the bar before it, up to its own bound (DuckDB's
 * bins hold the values up to their bound; the first holds everything up to its bound). A DATE column was binned as
 * TIMESTAMP, so a bound at midnight is written as the date.
 */
export function binFilter(uppers: readonly string[], index: number, type: string): string {
  const bound = (text: string): string => boundText(type === 'DATE' ? text.replace(/ 00:00:00$/, '') : text);
  const upper = `<=${bound(uppers[index] ?? '')}`;
  return index === 0 ? upper : `>${bound(uppers[index - 1] ?? '')} ${upper}`;
}

/**
 * RFC 4180 CSV, every value and column name exactly as it is. A single column writes an empty field as `""`, so that a
 * NULL row is no blank line.
 */
export function toCsv(columns: readonly GridColumn[], rows: readonly Row[]): string {
  const single = columns.length === 1;
  const header = columns.map((column) => column.name);
  const records = rows.map((row) => fields(columns, row));
  return `${[header, ...records]
    .map((record) => record.map((field) => (single && field === '' ? '""' : quoted(field, ','))).join(','))
    .join('\r\n')}\r\n`;
}

/** How text that a spreadsheet reads as a formula starts; a `-` counts only before text that is no `PLAIN_NUMBER`. */
const FORMULA_START = /^[=+@\t\r]/;
/** A number such as `-5` or `-0.5`, which stays as it is. */
const PLAIN_NUMBER = /^-?\d+(\.\d+)?$/;

/** The text with a leading `'` when a spreadsheet would read it as a formula. */
export function neutralised(text: string): string {
  return FORMULA_START.test(text) || (text.startsWith('-') && !PLAIN_NUMBER.test(text)) ? `'${text}` : text;
}

// A row's cells for the clipboard, with text cells neutralised so a spreadsheet that the text is pasted into does not
// read them as a formula; a number, boolean or nested value is left exact.
function neutralisedFields(columns: readonly GridColumn[], row: Row): string[] {
  return fields(columns, row).map((field, index) =>
    columns[index]?.kind === 'text' ? neutralised(field) : field,
  );
}

/**
 * Tab separated for the clipboard of Copy row and Copy all, which paste into spreadsheets: text cells and column names
 * are neutralised, fields are quoted where needed. Copy cell uses `cellCopyText` and stays exact.
 */
export function toTsv(columns: readonly GridColumn[], rows: readonly Row[], includeHeader: boolean): string {
  const header = columns.map((column) => neutralised(column.name));
  const records = rows.map((row) => neutralisedFields(columns, row));
  return (includeHeader ? [header, ...records] : records)
    .map((record) => record.map((field) => quoted(field, '\t')).join('\t'))
    .join('\n');
}

function fields(columns: readonly GridColumn[], row: Row): string[] {
  return columns.map((column, index) => cellCopyText(row[index] ?? null, column.kind));
}

function quoted(field: string, delimiter: string): string {
  return field.includes(delimiter) || /["\r\n]/.test(field) ? `"${field.replaceAll('"', '""')}"` : field;
}

// The text of a JSON number: BIGINT, HUGEINT and DECIMAL arrive as strings and are written with all their digits.
const JSON_NUMBER = /^-?(0|[1-9]\d*)(\.\d+)?([eE][+-]?\d+)?$/;

/** One value as JSON text: numbers stay exact, nested values stay nested, NULL is `null`. */
function jsonValue(value: GridValue, kind: GridColumn['kind']): string {
  if (value === null) return 'null';
  if (typeof value === 'boolean') return String(value);
  const text = String(value);
  if (kind === 'number' && JSON_NUMBER.test(text)) return text;
  if (kind === 'nested' && typeof value === 'string') {
    try {
      JSON.parse(value);
      return value;
    } catch {
      // Not JSON after all: written as a string below.
    }
  }
  return JSON.stringify(typeof value === 'number' ? text : value);
}

/**
 * The rows as a JSON array of objects, one object per line, keys in the order of the columns (two columns of one name
 * give two keys, as DuckDB writes them). BIGINT and DECIMAL keep all their digits; a number that JSON cannot hold (NaN,
 * Infinity) becomes a string. Nested values are nested JSON.
 */
export function toJson(columns: readonly GridColumn[], rows: readonly Row[]): string {
  const keys = columns.map((column) => JSON.stringify(column.name));
  const objects = rows.map(
    (row) =>
      `  {${columns.map((column, index) => `${keys[index]}: ${jsonValue(row[index] ?? null, column.kind)}`).join(', ')}}`,
  );
  return objects.length === 0 ? '[]\n' : `[\n${objects.join(',\n')}\n]\n`;
}

/**
 * The rows as a Markdown table with a header row: `|`, backslashes and what would render as Markdown or HTML are
 * escaped, a line break becomes `<br>`, NULL an empty cell or `NULL` (`nulls`). The same rules as the Markdown file of
 * Run to File and Export, which DuckDB writes.
 */
export function toMarkdown(
  columns: readonly GridColumn[],
  rows: readonly Row[],
  nulls: MarkdownNull,
): string {
  const lines = rows.map((row) =>
    markdownRow(
      columns.map((column, index) => {
        const value = row[index] ?? null;
        return value === null ? nullCell(nulls) : markdownCell(cellCopyText(value, column.kind));
      }),
    ),
  );
  return `${markdownHead(columns.map((column) => column.name))}${lines.map((line) => `${line}\n`).join('')}`;
}

const RESERVED_WINDOWS_NAME = /^(con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³])$/i;
const MAX_FILE_NAME_CHARACTERS = 80;

/**
 * A file name that is safe in a save dialog: no separators or reserved names, at most 80 characters, ends in
 * `.<extension>` (a plain word such as `csv`).
 */
export function safeFileName(name: string, extension: string): string {
  const word = extension.replace(/\W/g, '');
  const ending = `.${word}`;
  const bare = name.replace(/[\\/:*?"<>|\p{Cc}]/gu, '_').replace(new RegExp(`\\.${word}$`, 'i'), '');
  const stem = Array.from(bare)
    .slice(0, MAX_FILE_NAME_CHARACTERS)
    .join('')
    .replace(/[. ]+$/, '');
  const safe = RESERVED_WINDOWS_NAME.test(stem.split('.')[0]?.trimEnd() ?? '') ? `_${stem}` : stem;
  return `${safe === '' ? 'export' : safe}${ending}`;
}

/** `safeFileName` with the extension `csv`. */
export function safeCsvFileName(name: string): string {
  return safeFileName(name, 'csv');
}

/** `schema.table.csv` */
export function csvFileName(table: TableRef): string {
  return safeCsvFileName(fileStem(table));
}

/** `schema.table`, or the name alone without a schema (a file): the name of a file that the grid saves, before its extension. */
export function fileStem(table: TableRef): string {
  return table.schema === '' ? table.table : `${table.schema}.${table.table}`;
}

/** "3 of 1,000 rows (more rows exist) · 12 ms" */
export function statusText(data: GridData, shown: number): string {
  const total = data.rows.length;
  const rows =
    shown === total ? groupedPlural(total, 'row') : `${count(shown)} of ${groupedPlural(total, 'row')}`;
  return `${rows}${data.truncated ? ' (more rows exist)' : ''} · ${formatDuration(data.elapsedMs)}`;
}

// Rows drawn above and below the visible ones: enough for a panel that grows before the next scroll.
const WINDOW_MARGIN = 100;

/** The rows of a grid that are in the page, `first` up to but not including `last`. */
export interface RowWindow {
  readonly first: number;
  readonly last: number;
}

/**
 * The rows to draw for a scroll position: the current ones while they reach half a margin past the visible rows,
 * else the visible rows with a margin on each side. `first` is even, so the zebra stripes stay on their rows.
 */
export function rowWindow(
  current: RowWindow | undefined,
  rows: number,
  view: { readonly top: number; readonly height: number; readonly rowHeight: number },
): RowWindow {
  const start = Math.min(rows, Math.floor(view.top / view.rowHeight));
  const end = Math.min(rows, Math.max(start, Math.ceil((view.top + view.height) / view.rowHeight)));
  const half = WINDOW_MARGIN / 2;
  if (current && current.first <= Math.max(0, start - half) && current.last >= Math.min(rows, end + half)) {
    return current;
  }
  const first = Math.max(0, start - WINDOW_MARGIN);
  return { first: first - (first % 2), last: Math.min(rows, end + WINDOW_MARGIN) };
}

/** The search box of a grid over all columns (#503): its text, and whether `.*` takes it as a regular expression. */
export interface GridSearch {
  readonly text: string;
  readonly regex: boolean;
}

interface View {
  readonly sort: SortSpec | undefined;
  readonly filters: readonly string[];
  /** The search box, while it has text. */
  readonly search?: GridSearch;
}

/** A search box of the webview state, when it has text. */
function savedSearch(value: unknown): { readonly search?: GridSearch } {
  const saved: Record<string, unknown> = typeof value === 'object' && value !== null ? { ...value } : {};
  const { text, regex } = saved;
  return typeof text === 'string' && text !== '' && typeof regex === 'boolean'
    ? { search: { text, regex } }
    : {};
}

// The page is not retained while hidden; the webview state keeps sort, filters and search.
interface SavedView extends Omit<View, 'search'> {
  readonly result: string;
  /** Written also while the box is empty, so that it replaces the search of the state it is merged into. */
  readonly search: GridSearch | undefined;
}

function resultKey(data: GridData): string {
  return `${data.table.schema}.${data.table.table}|${data.rows.length}|${data.elapsedMs}`;
}

export function saveView(data: GridData, view: View): SavedView {
  return { result: resultKey(data), ...view, search: view.search };
}

/** The saved view when it matches this result; else an unsorted, unfiltered one. */
export function restoreView(saved: unknown, data: GridData): View {
  const fresh: View = { sort: undefined, filters: data.columns.map(() => '') };
  if (typeof saved !== 'object' || saved === null) {
    return fresh;
  }
  const { result, sort, filters, search } = saved as Record<string, unknown>;
  const validFilters =
    Array.isArray(filters) &&
    filters.length === data.columns.length &&
    filters.every((filter) => typeof filter === 'string');
  const columns = data.columns.length;
  if (result !== resultKey(data) || !validFilters) {
    return fresh;
  }
  if (sort === undefined) {
    return { sort: undefined, filters, ...savedSearch(search) };
  }
  const { column, direction } = (typeof sort === 'object' && sort !== null ? sort : {}) as Partial<SortSpec>;
  const valid =
    typeof column === 'number' &&
    Number.isInteger(column) &&
    column >= 0 &&
    column < columns &&
    (direction === 'asc' || direction === 'desc');
  return valid ? { sort: { column, direction }, filters, ...savedSearch(search) } : fresh;
}
