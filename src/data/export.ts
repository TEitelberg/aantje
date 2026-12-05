import { scrubbed } from '../duckdb/messages';
import { AantjeError } from '../errors';
import { copyStatement, countQuery, fileWriteFailure, needsColumns } from '../export/copy';
import type { ExportTarget } from '../export/copy';
import { EXCEL_EXTENSION, sheetLimitFailure } from '../export/excel';
import { wrapFile } from '../export/file';
import { exportPage, HTML_FOOT, htmlHead } from '../export/html';
import type { ExportOrigin } from '../export/html';
import { withWholeRelation } from './engine';
import { secretsOf } from './errors';
import { gridColumns } from './grid-values';
import type { DataAccess, TableRef } from './types';

/**
 * Export: writes all rows of a table or view at the snapshot of `access` to the file of the target, in the read-only
 * engine of the data preview with its checks; the rows written. The file is written by the engine; the lake stays as it
 * was. A CSV file holds every value as DuckDB writes it. Markdown, HTML and Excel bind the relation first (`LIMIT 0`) to
 * find its columns; Excel loads DuckDB's extension `excel` while the engine sets up. An HTML file gets the page around
 * the table that DuckDB wrote: the header says `origin` (connection, snapshot, logo), the rows written and the time.
 */
export async function exportRelation(
  access: DataAccess,
  table: TableRef,
  target: ExportTarget,
  signal?: AbortSignal,
  origin: ExportOrigin = {},
): Promise<number> {
  // The extension of the lake or `excel` may fail to load; the line of the engine names which.
  const extra =
    target.format === 'xlsx'
      ? { statements: EXCEL_EXTENSION, subject: 'A DuckDB extension that Export to Excel needs' }
      : undefined;
  const rows = await withWholeRelation(
    access,
    table,
    signal,
    async (connection, relation) => {
      const query = `SELECT * FROM ${relation}`;
      const columns = needsColumns(target)
        ? gridColumns(await connection.runAndReadAll(`${query} LIMIT 0`))
        : [];
      try {
        const result = await connection.runAndReadAll(copyStatement(query, target, columns));
        return Number(result.rowsChanged);
      } catch (cause) {
        // A file that cannot be written is no failure to read the lake, which the errors of a read would suggest.
        const { line } = scrubbed(cause, secretsOf(access));
        const failure = fileWriteFailure(line, target.path) ?? sheetLimitFailure(line);
        throw failure ? new AantjeError('QUERY_FAILED', failure, { cause: new Error(line) }) : cause;
      }
    },
    extra,
  );
  if (target.format === 'html') {
    const page = exportPage(`${table.schema}.${table.table}`, rows, origin);
    await wrapFile(target.path, htmlHead(page), HTML_FOOT);
  }
  return rows;
}

/** The rows of a table or view at the snapshot of `access`, counted before a Markdown or HTML file is written. */
export function countRelation(access: DataAccess, table: TableRef, signal?: AbortSignal): Promise<number> {
  return withWholeRelation(access, table, signal, async (connection, relation) => {
    const counted = await connection.runAndReadAll(countQuery(`SELECT * FROM ${relation}`));
    return Number(counted.getRowsJson()[0]?.[0] ?? 0);
  });
}
