import type * as Duckdb from '@duckdb/node-api';
import { AantjeError } from '../errors';
import type { SnapshotId } from '../catalog/model';
import {
  LAKE,
  changeColumnsQuery,
  changeCountsQuery,
  changesQuery,
  columnsQuery,
  dataPathQuery,
  newestSnapshotQuery,
  nextSnapshotQuery,
  snapshotExistsQuery,
  previewQuery,
  relationName,
  setupStatements,
} from './attach';
import { rowKindOf, summariseChanges, summaryLine } from './changes';
import type { ChangesSummary } from './changes';
import { loadEngine } from '../duckdb/engine';
import { extensionFailure, scrubbed } from '../duckdb/messages';
import { dataError, fileError, MISSING_LOCAL_FILE, MISSING_OBJECT, secretsOf } from './errors';
import type { CatalogFacts } from './errors';
import { fileRelation, readerExtensions } from './file-read';
import type { FileRef } from './file-read';
import { gridColumns, toGridValue, typeOf } from './grid-values';
import { maskSecrets } from '../secrets';
import { withoutInvisible } from '../markdown';
import { withOpenLake } from './open-lake';
import { withPlainFile, withPlainRelation } from './plain-relation';
import { notALake } from '../plain/reader';
import { CHANGE_COLUMNS, FILE_PREVIEW_LIMIT, PREVIEW_LIMIT } from './types';
import { guardRelation } from './guard';
import type { GuardOptions } from './guard';
import type { DataAccess, GridData, RelationColumn, TableRef } from './types';

/**
 * Reads a table's first rows in a private in-memory DuckDB with the DuckLake attached read-only; `signal` covers the
 * call.
 */
export function previewTable(access: DataAccess, table: TableRef, signal?: AbortSignal): Promise<GridData> {
  return withLake(access, table, signal, async (connection, alias) => {
    const started = performance.now();
    const reader = await connection.runAndReadAll(previewQuery(table, alias));
    const all = reader.getRowsJson().map((row) => row.map(toGridValue));
    return {
      table,
      columns: gridColumns(reader),
      rows: all.slice(0, PREVIEW_LIMIT),
      limit: PREVIEW_LIMIT,
      truncated: all.length > PREVIEW_LIMIT,
      elapsedMs: Math.round(performance.now() - started),
    };
  });
}

/**
 * Reads the first `FILE_PREVIEW_LIMIT` rows of a file of the Files folder with the reader of its kind (Preview File), and
 * one more to tell whether the file has more.
 */
export function previewFile(access: DataAccess, file: FileRef, signal?: AbortSignal): Promise<GridData> {
  return withFile(access, file, signal, async (connection, relation) => {
    const started = performance.now();
    const reader = await connection.runAndReadAll(
      `SELECT * FROM ${relation} LIMIT ${FILE_PREVIEW_LIMIT + 1}`,
    );
    const all = reader.getRowsJson().map((row) => row.map(toGridValue));
    return {
      // The grid saves a file under the name of its table; a file has no schema.
      table: { schema: '', table: file.name },
      columns: gridColumns(reader),
      rows: all.slice(0, FILE_PREVIEW_LIMIT),
      limit: FILE_PREVIEW_LIMIT,
      truncated: all.length > FILE_PREVIEW_LIMIT,
      elapsedMs: Math.round(performance.now() - started),
    };
  });
}

/**
 * Runs `use` on the file in a private in-memory DuckDB with the lake attached read-only at its newest snapshot and
 * signed in with the storage of the connection, as Inspect Parquet File reads its footer. `relation` is the reader of
 * the file's kind on its path. `access.timeoutMs` covers the attach only, so the read runs until it ends or `signal`
 * fires.
 */
export async function withFile<T>(
  access: DataAccess,
  file: FileRef,
  signal: AbortSignal | undefined,
  use: (connection: Duckdb.DuckDBConnection, relation: string) => Promise<T>,
): Promise<T> {
  if (access.plainDatabase) return withPlainFile(access, await access.plainDatabase(), file, signal, use);
  const newest = { ...access, snapshot: undefined };
  return withOpenLake({
    engine: await loadEngine(),
    access: newest,
    signal,
    setup: setupStatements(newest, undefined, undefined, {
      extensions: readerExtensions(file.kind),
      attach: [],
    }),
    limitSetupOnly: true,
    cancelledText: `Reading "${withoutInvisible(file.name)}" was cancelled.`,
    activity: `Reading "${withoutInvisible(file.name)}"`,
    use: ({ connection }) => use(connection, fileRelation(file)),
    fail: (cause, phase) =>
      Promise.resolve(cause instanceof AantjeError ? cause : fileError(cause, phase, access, file.name)),
  });
}

export interface ChangesResult {
  /** The first `PREVIEW_LIMIT` change rows as a grid with row kinds and a summary line. */
  readonly data: GridData;
  /** Counted over all changes of the range, not only the rows of `data`. */
  readonly summary: ChangesSummary;
}

/**
 * Rows a table gained, lost or changed after snapshot `from` up to `to` (inclusive), via `table_changes`; an expired
 * `from` starts at the next existing snapshot, no-op updates are dropped.
 */
export async function readChanges(
  access: DataAccess,
  table: TableRef,
  range: { readonly from: SnapshotId; readonly to: SnapshotId },
  signal?: AbortSignal,
): Promise<ChangesResult> {
  const { from, to } = range;
  if (access.plainDatabase) throw notALake('Show Changes');
  if (!Number.isSafeInteger(from) || !Number.isSafeInteger(to) || from < 0 || to <= from) {
    throw new AantjeError(
      'QUERY_FAILED',
      `The changes of "${table.schema}.${table.table}" need two snapshots, the second after the first (got @${from} and @${to}).`,
    );
  }
  return withLake(
    access,
    table,
    signal,
    async (connection) => {
      const started = performance.now();
      // table_changes is inclusive and refuses an expired start. When `from` exists, the feed starts there, so that the
      // changes of an expired snapshot after it are listed (the engine accepts one inside a range), and the rows of `from`
      // itself are left out. When `from` has expired, it begins at the first existing snapshot after it. A missing `to`
      // still gets the error that names it.
      const exists =
        Number((await connection.runAndReadAll(snapshotExistsQuery(from))).getRowsJson()[0]?.[0]) > 0;
      const next = (await connection.runAndReadAll(nextSnapshotQuery(from))).getRowsJson()[0]?.[0];
      const start = exists ? from : next === null || next === undefined ? to : Number(next);
      const columns = (await connection.runAndReadAll(changeColumnsQuery(table, start, to))).columnNames();
      const reader = await connection.runAndReadAll(changesQuery(table, start, to, columns, from));
      const read = reader.getRowsJson().map((row) => row.map(toGridValue));
      const more = read.length > PREVIEW_LIMIT;
      // A row of a change type this version does not know is left out; the summary counts them over the range.
      const known = read
        .flatMap((row) => {
          const kind = rowKindOf(row[CHANGE_COLUMNS - 1]);
          return kind === undefined ? [] : [{ row, kind }];
        })
        .slice(0, PREVIEW_LIMIT);
      if (more && known.at(-1)?.kind === 'update-before') {
        known.pop();
      }
      const rows = known.map(({ row }) => row);
      const groups = (
        await connection.runAndReadAll(changeCountsQuery(table, start, to, columns, from))
      ).getRowsJson();
      const summary = summariseChanges(
        groups.map(([snapshot, changeType, count]) => ({
          snapshot: Number(snapshot),
          changeType: typeof changeType === 'string' ? changeType : '',
          rows: Number(count),
        })),
        range,
        more,
      );
      return {
        data: {
          table,
          columns: gridColumns(reader),
          rows,
          limit: PREVIEW_LIMIT,
          truncated: more,
          elapsedMs: Math.round(performance.now() - started),
          rowKinds: known.map(({ kind }) => kind),
          summary: summaryLine(summary, rows.length),
        },
        summary,
      };
    },
    // The read uses table_changes over the range, which also reads data and delete files of older snapshots.
    { range: { from, to } },
  );
}

/**
 * The columns of a table or view as DuckDB resolves them. Binding a view's SQL opens files of table functions such as
 * `read_csv`, so call it for a view only after the user trusted the connection.
 */
export function describeRelation(
  access: DataAccess,
  table: TableRef,
  signal?: AbortSignal,
): Promise<readonly RelationColumn[]> {
  return withLake(access, table, signal, async (connection, alias) => {
    // Types come from the result as in the grid: DESCRIBE quotes struct field names only where required, so the tree
    // and grid header would differ. DESCRIBE supplies only nullability (its third column, 'YES' / 'NO').
    const result = await connection.runAndReadAll(columnsQuery(table, alias));
    const described = (
      await connection.runAndReadAll(`DESCRIBE ${columnsQuery(table, alias)}`)
    ).getRowsJson();
    return result.columnNames().map((name, index): RelationColumn => ({
      name,
      type: typeOf(result, index),
      nullable: (described[index]?.[2] ?? 'YES') !== 'NO',
    }));
  });
}

/**
 * Runs the checks that come before a read and reads nothing: for code that hands a relation to an engine of the user
 * (the notebook) and must not do so for one that aantje refuses to read.
 */
export function checkRelation(access: DataAccess, table: TableRef, signal?: AbortSignal): Promise<void> {
  return withLake(access, table, signal, () => Promise.resolve());
}

/** Further extensions that an engine installs and loads while it sets up, and what needs them, for the message. */
export interface ExtraExtensions {
  readonly statements: readonly string[];
  /** E.g. "A DuckDB extension that Export to Excel needs", followed by "could not be installed or loaded". */
  readonly subject: string;
}

/**
 * Runs `use` on all rows of a table or view at the snapshot of `access`, after the checks of a read and in the same
 * transaction: for work on the whole relation, such as Export, which writes it to a file. `relation` is its quoted name
 * in the engine. `access.timeoutMs` covers the attach only, so the work runs until it ends or `signal` fires. `extra`
 * loads further extensions with those of the lake, before the attach (the Excel writer of Export).
 */
export function withWholeRelation<T>(
  access: DataAccess,
  table: TableRef,
  signal: AbortSignal | undefined,
  use: (connection: Duckdb.DuckDBConnection, relation: string) => Promise<T>,
  extra?: ExtraExtensions,
): Promise<T> {
  return withLake(access, table, signal, (connection, alias) => use(connection, relationName(table, alias)), {
    limitSetupOnly: true,
    ...(extra ? { extra } : {}),
  });
}

// The read of a relation, in an engine of its own with the lake attached, or on the shared database of a `plain`
// connection (#512); `query` gets the name that stands for the catalog in a three-part name.
async function withLake<T>(
  access: DataAccess,
  table: TableRef,
  signal: AbortSignal | undefined,
  query: (connection: Duckdb.DuckDBConnection, alias: string) => Promise<T>,
  options: Pick<GuardOptions, 'range'> & {
    readonly limitSetupOnly?: boolean;
    readonly extra?: ExtraExtensions;
  } = {},
): Promise<T> {
  const subject = `"${table.schema}.${table.table}"`;
  const { extra } = options;
  if (access.plainDatabase) {
    const limited = options.limitSetupOnly !== true && access.timeoutMs !== undefined;
    return withPlainRelation(
      access,
      await access.plainDatabase(),
      table,
      signal,
      async (connection, alias) => {
        if (extra) await loadExtra(connection, extra, access);
        return query(connection, alias);
      },
      {
        cancelledText: `Reading ${subject} was cancelled.`,
        activity: `Reading ${subject}`,
        ...(limited ? { limitMs: access.timeoutMs } : {}),
      },
    );
  }
  return withOpenLake({
    engine: await loadEngine(),
    access,
    signal,
    setup: extra
      ? setupStatements(access, undefined, undefined, { extensions: extra.statements, attach: [] })
      : setupStatements(access),
    limitSetupOnly: options.limitSetupOnly ?? false,
    cancelledText: `Reading ${subject} was cancelled.`,
    activity: `Reading ${subject}`,
    use: async ({ connection }) => {
      // One transaction for the checks and the read: both see the snapshot that the first statement pins, so an author
      // of the catalog cannot swap a view or a file path between them (on PostgreSQL, where the writer is not locked out).
      await connection.run('BEGIN TRANSACTION');
      try {
        // Before the first statement that binds the relation: a view's SQL runs with the user's rights, and a file path
        // is an address. Trust follows what is read at this snapshot; an untrusted view is refused for the caller to ask.
        await guardRelation(connection, table, access.snapshot, {
          trusted: access.viewsTrusted,
          range: options.range,
          storage: access.storage?.config,
        });
        return await query(connection, LAKE);
      } finally {
        // Also after a failure, which leaves the transaction aborted; the error handler asks the connection more.
        await connection.run('ROLLBACK').catch(() => undefined);
      }
    },
    fail: async (cause, phase, connection) => {
      if (cause instanceof AantjeError) {
        return cause;
      }
      if (phase === 'extension' && extra) {
        // An extension of the lake or the further one: the line of the engine names it.
        return extensionFailure(extra.subject, scrubbed(cause, secretsOf(access)).line);
      }
      // A gone file reads differently at an older snapshot, so ask for the newest.
      const facts =
        connection &&
        phase === 'query' &&
        (MISSING_OBJECT.test(String(cause)) || MISSING_LOCAL_FILE.test(String(cause)))
          ? await catalogFacts(connection, access)
          : {};
      return dataError(cause, phase, access, table, facts);
    },
  });
}

// The further extensions of a read on a shared database, which loads them for every connection of it.
async function loadExtra(
  connection: Duckdb.DuckDBConnection,
  extra: ExtraExtensions,
  access: DataAccess,
): Promise<void> {
  try {
    for (const sql of extra.statements) await connection.run(sql);
  } catch (cause) {
    throw extensionFailure(extra.subject, scrubbed(cause, secretsOf(access)).line);
  }
}

/** Facts for error messages only; what the catalog cannot answer is left out. Exported for its test. */
export async function catalogFacts(
  connection: Pick<Duckdb.DuckDBConnection, 'runAndReadAll'>,
  access: DataAccess,
): Promise<CatalogFacts> {
  const first = async (sql: string): Promise<unknown> => {
    try {
      return (await connection.runAndReadAll(sql)).getRowsJson()[0]?.[0];
    } catch {
      return undefined;
    }
  };
  const newest = access.snapshot === undefined ? undefined : await first(newestSnapshotQuery());
  const dataPath = await first(dataPathQuery());
  return {
    ...(newest === null || newest === undefined ? {} : { newest: Number(newest) }),
    ...(typeof dataPath === 'string' ? { dataPath: maskSecrets(dataPath, secretsOf(access)) } : {}),
  };
}
