// Export as File of a grid as Excel or HTML (#504): the page names the rows shown, sorted and filtered, by their places;
// the extension writes them from its own copy of the rows. The preview of a table has no session left, so a one-shot
// in-memory DuckDB writes the Excel file: the rows go in as text through the appender, are cast back to the types of
// their columns there (the text of the grid is DuckDB's own, so the values stay exact) and leave by `COPY`.
import { quoteIdentifier, quoteLiteral } from '../catalog/ddl';
import { STOP_EXTENSIONS } from '../data/attach';
import { withOpenLake } from '../data/open-lake';
import type { OpenSettings } from '../data/open-lake';
import type { GridColumn, GridValue } from '../data/types';
import { loadEngine } from '../duckdb/engine';
import { extensionFailure, firstLine } from '../duckdb/messages';
import { AantjeError, messageOf } from '../errors';
import { cellText } from '../grid/model';
import {
  EXCEL_EXTENSION,
  EXCEL_SUBJECT,
  sheetLimitFailure,
  XLSX_OPTIONS,
  XLSX_TYPED,
  xlsxColumn,
} from './excel';
import { htmlDocument, htmlTable } from './html';
import type { HtmlPage } from './html';

type Row = readonly GridValue[];

/** The rows of `rows` at the places that the page named, in its order; undefined when a place is not one of them. */
export function rowsAt(rows: readonly Row[], places: readonly number[]): Row[] | undefined {
  const picked: Row[] = [];
  for (const place of places) {
    const row = rows[place];
    if (row === undefined) return undefined;
    picked.push(row);
  }
  return picked;
}

/** The rows as an HTML page: each value as the grid shows it, a nested one as its JSON text, numbers right aligned. */
export function rowsHtml(page: HtmlPage, columns: readonly GridColumn[], rows: readonly Row[]): string {
  const texts = rows.map((row) =>
    columns.map(({ kind }, index) => {
      const value = row[index] ?? null;
      return value === null ? null : cellText(value, kind).text;
    }),
  );
  const head = columns.map(({ name, type, kind }) => ({ name, type, number: kind === 'number' }));
  return htmlDocument(page, htmlTable(head, texts));
}

const TABLE = 'aantje_rows';

/**
 * Writes the rows to the Excel file at `path` with a one-shot DuckDB, which installs and loads the extension `excel`
 * while it sets up; the rows written. A column of a type that DuckDB writes as a number, a date or a boolean is cast back
 * to it (`XLSX_TYPED`); any other stays the text that the grid shows, a nested value its JSON text.
 */
export async function writeRowsXlsx(
  columns: readonly GridColumn[],
  rows: readonly Row[],
  path: string,
  settings: OpenSettings,
  signal?: AbortSignal,
): Promise<number> {
  if (columns.length === 0) throw new AantjeError('QUERY_FAILED', 'The grid has no columns to write.');
  const positions = columns.map((_, index) => quoteIdentifier(`c${index + 1}`));
  const values = columns.map(({ name, type }, index) => {
    const position = positions[index] ?? '';
    return XLSX_TYPED.test(type)
      ? xlsxColumn(`CAST(${position} AS ${type})`, type, name)
      : xlsxColumn(position, 'VARCHAR', name);
  });
  return withOpenLake({
    engine: await loadEngine('; writing an Excel file needs it.'),
    access: settings,
    signal,
    setup: [
      ...EXCEL_EXTENSION,
      ...STOP_EXTENSIONS,
      `CREATE TABLE ${TABLE} (${positions.map((position) => `${position} VARCHAR`).join(', ')})`,
    ],
    limitSetupOnly: true,
    cancelledText: 'Writing the Excel file was cancelled.',
    activity: 'Writing the Excel file',
    use: async ({ connection }) => {
      const appender = await connection.createAppender(TABLE);
      try {
        for (const row of rows) {
          for (let index = 0; index < columns.length; index++) {
            const value = row[index] ?? null;
            if (value === null) appender.appendNull();
            else appender.appendVarchar(String(value));
          }
          appender.endRow();
        }
        appender.flushSync();
      } finally {
        appender.closeSync();
      }
      const copy = `COPY (SELECT ${values.join(', ')} FROM ${TABLE}) TO ${quoteLiteral(path)} (${XLSX_OPTIONS})`;
      return Number((await connection.runAndReadAll(copy)).rowsChanged);
    },
    fail: (cause, phase) => {
      const line = firstLine(messageOf(cause));
      if (cause instanceof AantjeError) return cause;
      if (phase === 'extension') return extensionFailure(EXCEL_SUBJECT, line);
      return new AantjeError(
        'QUERY_FAILED',
        sheetLimitFailure(line) ?? `Cannot write the Excel file: ${line}`,
        {
          cause: new Error(line),
        },
      );
    },
  });
}
