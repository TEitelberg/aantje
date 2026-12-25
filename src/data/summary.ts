import type { ColumnSummary } from '../grid/column-summary';
import { summarize } from '../grid/summary-queries';
import { newestSnapshotQuery } from './attach';
import { withFile, withWholeRelation } from './engine';
import type { FileRef } from './file-read';
import type { DataAccess, TableRef } from './types';

/**
 * The summary of the columns of a table or view at the snapshot of `access`, for the pane of the data preview: SUMMARIZE
 * and its queries over all rows, in the read-only engine of the preview with its checks. A read of the newest snapshot
 * names the snapshot it read.
 */
export function summarizeRelation(
  access: DataAccess,
  table: TableRef,
  signal?: AbortSignal,
): Promise<ColumnSummary> {
  return withWholeRelation(access, table, signal, async (connection, relation) => {
    const run = async (sql: string): Promise<readonly (readonly unknown[])[]> =>
      (await connection.runAndReadAll(sql)).getRowsJson();
    // A DuckDB database without DuckLake has no snapshot to name (#512).
    const newest = access.plainDatabase
      ? undefined
      : (access.snapshot ?? (await run(newestSnapshotQuery()))[0]?.[0]);
    const found = await summarize(run, `SELECT * FROM ${relation}`);
    return {
      cover: {
        kind: 'table',
        rows: found.rows,
        ...(newest === null || newest === undefined ? {} : { snapshot: Number(newest) }),
        ...(found.sample === undefined ? {} : { sample: found.sample }),
      },
      columns: found.columns,
    };
  });
}

/** The summary of the columns of a file of the Files folder, for the pane of Preview File: the same queries over the file. */
export function summarizeFile(
  access: DataAccess,
  file: FileRef,
  signal?: AbortSignal,
): Promise<ColumnSummary> {
  return withFile(access, file, signal, async (connection, relation) => {
    const run = async (sql: string): Promise<readonly (readonly unknown[])[]> =>
      (await connection.runAndReadAll(sql)).getRowsJson();
    const found = await summarize(run, `SELECT * FROM ${relation}`);
    return {
      cover: {
        kind: 'file',
        rows: found.rows,
        ...(found.sample === undefined ? {} : { sample: found.sample }),
      },
      columns: found.columns,
    };
  });
}
