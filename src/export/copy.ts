// The COPY statement of Run to File and Export: a whole result or relation written to a local file, without the row
// limit of the grid. Catalog names and paths are hostile input: the path is a literal, every column name an identifier.
import { basename, dirname } from 'node:path';
import { quoteIdentifier, quoteLiteral } from '../catalog/ddl';
import { kindOf } from '../data/grid-values';
import { NESTED_TYPE, xlsxColumn, XLSX_OPTIONS } from './excel';
import {
  HTML_CELL_END,
  HTML_NULL_CELL,
  HTML_TABLE_FOOT,
  htmlCellStart,
  htmlTableHead,
  SQL_HTML_ESCAPES,
} from './html';
import type { HtmlColumn } from './html';
import { markdownHead, nullCell, SQL_LINE_BREAK, SQL_SPECIAL } from './markdown';
import type { MarkdownNull } from './markdown';

/** The formats of the file; the extension of the chosen file decides. */
export type ExportFormat = 'csv' | 'parquet' | 'json' | 'markdown' | 'xlsx' | 'html';

/** A JSON file holds the rows as one object per line (newline-delimited JSON), or as one array of objects. */
export type JsonLayout = 'lines' | 'array';

/**
 * The file that a run writes: the local path chosen in the save dialog and its format; for JSON, its layout; for
 * Markdown, how a NULL shows. A CSV file holds every value as DuckDB writes it.
 */
export type ExportTarget = TargetFile &
  (
    | { readonly format: 'parquet' | 'csv' | 'xlsx' | 'html' }
    | { readonly format: 'json'; readonly layout: JsonLayout }
    | { readonly format: 'markdown'; readonly nulls: MarkdownNull }
  );

/** Where the file is written, and the place that messages name when that is another one (see `temporaryPathFor`). */
interface TargetFile {
  readonly path: string;
  readonly shown?: string;
}

/** The place of the file as messages name it: the one the user chose. */
export const shownPath = (target: TargetFile): string => target.shown ?? target.path;

/** A column of a result as DuckDB binds it. */
export interface BoundColumn {
  readonly name: string;
  /** DuckDB type name, e.g. `DECIMAL(10,2)`. */
  readonly type: string;
}

const EXTENSIONS: Readonly<Record<string, ExportFormat>> = {
  csv: 'csv',
  parquet: 'parquet',
  json: 'json',
  ndjson: 'json',
  jsonl: 'json',
  md: 'markdown',
  markdown: 'markdown',
  xlsx: 'xlsx',
  html: 'html',
  htm: 'html',
};

/** The extension of a file name in lower case, without the dot; empty for none. */
export function extensionOf(path: string): string {
  return /\.([^./\\]+)$/.exec(path)?.[1]?.toLowerCase() ?? '';
}

/** The format that a file asks for by its extension, in any case; undefined for another extension. */
export function formatOfPath(path: string): ExportFormat | undefined {
  return Object.hasOwn(EXTENSIONS, extensionOf(path)) ? EXTENSIONS[extensionOf(path)] : undefined;
}

/**
 * Whether the COPY statement needs the bound columns of its query: Markdown and HTML write each column as the text of a
 * cell, under a header of the names; Excel writes a nested value as its JSON text and a NaN or infinite one as nothing.
 */
export function needsColumns(target: ExportTarget): boolean {
  return target.format === 'markdown' || target.format === 'html' || target.format === 'xlsx';
}

/** Whether the rows are counted before the file is written: a table to read is asked about when it is long. */
export function countsFirst(target: ExportTarget): boolean {
  return target.format === 'markdown' || target.format === 'html';
}

/** Counts the rows of a query, before a Markdown or HTML file is written. */
export function countQuery(query: string): string {
  return `SELECT count(*) FROM (\n${query}\n) AS ${RESULT}`;
}

/** Binds a query without running it; each row of the result holds the name and the type of one column. */
export function describeQuery(query: string): string {
  return `DESCRIBE ${query}`;
}

/**
 * The message for a file that the engine could not write, when its message names the file of the target or the
 * temporary file that DuckDB writes next to it (folder gone, access denied, open in another program); undefined for
 * another failure, such as a data file of the lake that cannot be read.
 */
export function fileWriteFailure(message: string, path: string): string | undefined {
  // The words of the engine, or the session's translation of them, which says "the file <path> does not exist on this
  // machine (<answer of the system>)" under "Cannot read a data file": the wrong step for a write (#432).
  const match =
    /Cannot open file "([^"]+)": ([^\r\n]*)/.exec(message) ??
    /the file (.+?) does not exist on this machine \(([^)]*)\)/.exec(message);
  const named = match?.[1];
  if (!match || !named || dirname(named) !== dirname(path) || !basename(named).endsWith(basename(path))) {
    return undefined;
  }
  return `Cannot write the file "${path}": ${(match[2] ?? '').replace(/\.$/, '')}.`;
}

// The names of the SELECT around the query for Markdown, HTML and Excel; the query keeps its own names inside the CTE.
const RESULT = 'aantje_result';
const COLUMNS = 'aantje_columns';

/** Where the query starts in the statement of `copyStatement`: error positions of the engine map back by it. */
export function queryOffset(target: ExportTarget): number {
  return prefixOf(target).length;
}

// The text before the query does not depend on the columns, so that a caller knows where the query starts before it
// binds the columns. A line break follows the query, in case it ends in a comment.
function prefixOf(target: ExportTarget): string {
  return needsColumns(target) ? `COPY (WITH ${RESULT} AS (\n` : 'COPY (\n';
}

/**
 * The statement that writes all rows of `query` to the file of the target: `COPY (<query>) TO '<path>' (...)`. CSV is
 * UTF-8 without a byte order mark, with a header row and commas, every value as DuckDB writes it. Parquet keeps the
 * DuckDB types and is compressed with zstd. JSON is DuckDB's, one object per row with nested values nested. Markdown is
 * a table that a SELECT around the query writes line by line, HTML the table of a page (`html.ts`), whose head and foot
 * `wrapFile` puts around it afterwards, and Excel one sheet of DuckDB's extension `excel` (`excel.ts`); these three
 * need the bound `columns`.
 */
export function copyStatement(
  query: string,
  target: ExportTarget,
  columns: readonly BoundColumn[] = [],
): string {
  const select = selectOf(target, columns);
  const source =
    select === undefined ? `${prefixOf(target)}${query}\n)` : `${prefixOf(target)}${query}\n) ${select})`;
  return `${source} TO ${quoteLiteral(target.path)} (${copyOptions(target, columns)})`;
}

// The SELECT around the query, after the CTE that holds it; undefined for a format that copies the query as it is.
function selectOf(target: ExportTarget, columns: readonly BoundColumn[]): string | undefined {
  switch (target.format) {
    case 'markdown':
      return markdownSelect(columns, target.nulls);
    case 'html':
      return htmlSelect(columns);
    case 'xlsx':
      return xlsxSelect(columns);
    default:
      return undefined;
  }
}

function copyOptions(target: ExportTarget, columns: readonly BoundColumn[]): string {
  switch (target.format) {
    case 'parquet':
      return 'FORMAT parquet, COMPRESSION zstd';
    case 'json':
      return target.layout === 'array' ? 'FORMAT json, ARRAY true' : 'FORMAT json';
    case 'markdown':
      // DuckDB has no Markdown writer: its CSV writer puts out the lines of the table as they are, without quotes, after
      // the header; the suffix ends the last line.
      return `FORMAT csv, HEADER false, QUOTE '', ESCAPE '', PREFIX ${quoteLiteral(markdownHead(columns.map(({ name }) => name)))}, SUFFIX ${quoteLiteral('\n')}`;
    case 'html':
      // As for Markdown: the head of the table first; the suffix ends the line of the last row, then the table.
      return `FORMAT csv, HEADER false, QUOTE '', ESCAPE '', PREFIX ${quoteLiteral(htmlTableHead(htmlColumns(columns)))}, SUFFIX ${quoteLiteral(`\n${HTML_TABLE_FOOT}`)}`;
    case 'xlsx':
      return XLSX_OPTIONS;
    case 'csv':
      return "FORMAT csv, HEADER true, DELIMITER ','";
  }
}

/** The columns of an HTML table from the bound columns: a number is right aligned. */
export function htmlColumns(columns: readonly BoundColumn[]): HtmlColumn[] {
  return columns.map(({ name, type }) => ({ name, type, number: kindOf(type) === 'number' }));
}

// The positions of the columns, by which the SELECT around the query names them: the names of a query may repeat.
function positionsOf(columns: readonly BoundColumn[], format: string): string[] {
  if (columns.length === 0) throw new Error(`${format} needs the columns of the query.`);
  return columns.map((_, index) => quoteIdentifier(`c${index + 1}`));
}

// The text of a value as the grid shows it: a struct, map, list or array as JSON, every other value as DuckDB casts it.
function textOf(value: string, type: string): string {
  return NESTED_TYPE.test(type) ? `CAST(to_json(${value}) AS VARCHAR)` : `CAST(${value} AS VARCHAR)`;
}

// One line of the table per row, from the text of each value: `markdownCell` of markdown.ts in SQL.
function markdownSelect(columns: readonly BoundColumn[], nulls: MarkdownNull): string {
  const positions = positionsOf(columns, 'Markdown');
  const cells = columns.map(({ type }, index) => {
    const text = textOf(positions[index] ?? '', type);
    const escaped = `regexp_replace(regexp_replace(${text}, ${quoteLiteral(SQL_SPECIAL[0])}, ${quoteLiteral(SQL_SPECIAL[1])}, 'g'), ${quoteLiteral(SQL_LINE_BREAK[0])}, ${quoteLiteral(SQL_LINE_BREAK[1])}, 'g')`;
    return `COALESCE(${escaped}, ${quoteLiteral(nullCell(nulls))})`;
  });
  const line = `'| ' || ${cells.join(" || ' | ' || ")} || ' |'`;
  return `SELECT ${line} AS line FROM ${RESULT} AS ${COLUMNS}(${positions.join(', ')})`;
}

// One row of the table per line, from the text of each value: `htmlCell` of html.ts in SQL.
function htmlSelect(columns: readonly BoundColumn[]): string {
  const positions = positionsOf(columns, 'HTML');
  const cells = columns.map(({ type }, index) => {
    const escaped = SQL_HTML_ESCAPES.reduce(
      (text, [from, to]) => `replace(${text}, ${quoteLiteral(from)}, ${quoteLiteral(to)})`,
      textOf(positions[index] ?? '', type),
    );
    const start = quoteLiteral(htmlCellStart(kindOf(type) === 'number'));
    return `COALESCE(${start} || ${escaped} || ${quoteLiteral(HTML_CELL_END)}, ${quoteLiteral(HTML_NULL_CELL)})`;
  });
  return `SELECT '<tr>' || ${cells.join(' || ')} || '</tr>' AS line FROM ${RESULT} AS ${COLUMNS}(${positions.join(', ')})`;
}

// The columns under their own names, the header of the sheet; each value as the Excel file gets it (`xlsxValue`).
function xlsxSelect(columns: readonly BoundColumn[]): string {
  const positions = positionsOf(columns, 'An Excel file');
  const values = columns.map(({ name, type }, index) => xlsxColumn(positions[index] ?? '', type, name));
  return `SELECT ${values.join(', ')} FROM ${RESULT} AS ${COLUMNS}(${positions.join(', ')})`;
}
