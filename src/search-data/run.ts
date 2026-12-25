// The engine of Search Data: one private, read-only in-memory DuckDB with the lake attached at the snapshot the tree
// shows, a few connections of it that each search one table at a time, every table in a transaction of its own that
// starts with the checks of a read (`guardRelation`), and a time limit per table. Nothing changes the lake: no index, no
// `fts` extension.
import type * as Duckdb from '@duckdb/node-api';
import { quoteIdentifier, quoteLiteral } from '../catalog/ddl';
import { interruptRepeatedly, loadEngine, MAX_TIMEOUT_MS } from '../duckdb/engine';
import { scrubbed } from '../duckdb/messages';
import { AantjeError, messageOf, userMessageOf } from '../errors';
import { visibleLine } from '../markdown';
import { relationName, setupStatements } from '../data/attach';
import { dataError, secretsOf } from '../data/errors';
import { guardPlainRelation, guardRelation } from '../data/guard';
import { withOpenLake } from '../data/open-lake';
import { withPlainConnection } from '../data/plain-relation';
import type { PlainDatabase } from '../plain/database';
import type { DataAccess, TableRef } from '../data/types';
import { VALUE_CHARS } from './model';
import type { ColumnFound, SearchOptions, SearchTable, TableOutcome } from './model';
import { regexCheckQuery, searchQuery, searchedColumns } from './sql';
import type { SearchColumn } from './sql';

/** Tables searched at the same time, each on a connection of its own. */
export const TABLES_AT_ONCE = 3;

// How long a connection waits for a statement it interrupted before it gives up on the connection.
const INTERRUPT_GRACE_MS = 3000;
// The session variable that carries the text on a Quack catalog, whose extension loses bound parameters (#323 there).
const TEXT_VARIABLE = 'aantje_search_text';
const CANCELLED = 'Search Data was cancelled.';

export interface SearchRequest {
  /** The snapshot of the access is the one searched. */
  readonly access: DataAccess;
  readonly tables: readonly SearchTable[];
  readonly options: SearchOptions;
  readonly atOnce?: number;
}

/** One connection of the engine and the statement it gave up on, until that ends. */
interface Lane {
  readonly connection: Duckdb.DuckDBConnection;
  pending?: Promise<void>;
  /** An interrupted statement did not end: the lane takes no more tables. */
  stuck: boolean;
}

/** The text as the queries name it: the parameter with its value, or the session variable. */
interface TextBinding {
  readonly sql: string;
  readonly values: readonly string[];
}

const cancelled = (): AantjeError => new AantjeError('ABORTED', CANCELLED);

/** Why `stop` fired, as an error. */
const reasonOf = (stop: AbortSignal): Error => (stop.reason instanceof Error ? stop.reason : cancelled());

/** Waits for `promise` up to `ms`; true when it ended in time. */
async function within(promise: Promise<void>, ms: number): Promise<boolean> {
  let timer: NodeJS.Timeout | undefined;
  let ended = false;
  await Promise.race([
    promise.then(() => void (ended = true)),
    new Promise<void>((resolve) => {
      timer = setTimeout(resolve, ms);
    }),
  ]);
  clearTimeout(timer);
  return ended;
}

/** Interrupts the statement until it ends; the lane waits for it before its next statement. */
function giveUp(lane: Lane, running: Promise<unknown>): void {
  const stop = interruptRepeatedly(lane.connection);
  lane.pending = running.then(
    () => undefined,
    () => undefined,
  );
  void lane.pending.finally(() => {
    stop();
    lane.pending = undefined;
  });
}

/** Runs one statement; `stop` gives up on it (the statement is interrupted) and rejects with its reason. */
async function rowsOf(
  lane: Lane,
  sql: string,
  values: readonly string[],
  stop: AbortSignal,
): Promise<unknown[][]> {
  if (stop.aborted) throw reasonOf(stop);
  const running = lane.connection
    .runAndReadAll(sql, values.length === 0 ? undefined : [...values])
    .then((reader): unknown[][] => reader.getRowsJson());
  let onAbort: (() => void) | undefined;
  const stopped = new Promise<never>((_, reject) => {
    onAbort = () => reject(reasonOf(stop));
    stop.addEventListener('abort', onAbort, { once: true });
  });
  try {
    return await Promise.race([running, stopped]);
  } finally {
    if (onAbort) stop.removeEventListener('abort', onAbort);
    if (stop.aborted) giveUp(lane, running);
  }
}

/** A value found, on one line and cut after `VALUE_CHARS` characters. */
export function cutValue(value: string): string {
  const characters = Array.from(visibleLine(value));
  return characters.length > VALUE_CHARS
    ? `${characters.slice(0, VALUE_CHARS).join('')}…`
    : characters.join('');
}

/** The columns with hits of the one row of `searchQuery`: a count and the values found per column. */
function hitsOf(columns: readonly SearchColumn[], row: readonly unknown[]): ColumnFound[] {
  return columns.flatMap((column, index) => {
    const hits = Number(row[2 * index] ?? 0);
    const found = row[2 * index + 1];
    const values = Array.isArray(found) ? found.map((value) => cutValue(String(value))) : [];
    return hits > 0 ? [{ column: column.name, kind: column.kind, hits, values }] : [];
  });
}

interface TableSearch {
  readonly access: DataAccess;
  readonly options: SearchOptions;
  readonly text: TextBinding;
  /** The shared database of a DuckDB connection without DuckLake (#512), whose own name takes the place of `lake`. */
  readonly plain?: Pick<PlainDatabase, 'catalog' | 'inMemory'>;
}

/** The checks of a read, the columns of the chosen kinds, then the one query; inside the transaction of the table. */
async function searchInTransaction(
  lane: Lane,
  table: TableRef,
  search: TableSearch,
  stop: AbortSignal,
): Promise<TableOutcome> {
  const { access, options, text } = search;
  const rows = (sql: string): Promise<unknown[][]> => rowsOf(lane, sql, [], stop);
  const checked = {
    runAndReadAll: async (sql: string) => {
      const found = await rows(sql);
      return { getRowsJson: () => found };
    },
  };
  const { plain } = search;
  if (plain) {
    // A database in memory holds only what the user made in this window: its views need no trust.
    await guardPlainRelation(checked, table, {
      trusted: plain.inMemory || access.viewsTrusted === true,
      catalog: plain.catalog,
    });
  } else {
    await guardRelation(checked, table, access.snapshot, {
      trusted: access.viewsTrusted,
      storage: access.storage?.config,
    });
  }
  const relation = plain ? relationName(table, quoteIdentifier(plain.catalog)) : relationName(table);
  const described = (await rows(`DESCRIBE SELECT * FROM ${relation}`)).map(([name, type]) => ({
    name: String(name),
    type: String(type),
  }));
  const columns = searchedColumns(described, options);
  if (columns.length === 0) return { kind: 'skipped' };
  const [row] = await rowsOf(lane, searchQuery(relation, columns, options, text.sql), text.values, stop);
  return { kind: 'searched', hits: hitsOf(columns, row ?? []) };
}

/** The time limit of a table: its signal fires with the `TIMEOUT` error; without `access.timeoutMs` it never fires. */
function tableLimit(access: DataAccess, table: TableRef): { signal: AbortSignal; clear: () => void } {
  const limit = new AbortController();
  const ms = access.timeoutMs;
  if (ms === undefined) return { signal: limit.signal, clear: () => undefined };
  const timer = setTimeout(
    () =>
      limit.abort(
        new AantjeError(
          'TIMEOUT',
          `"${table.schema}.${table.table}" took longer than the time limit of ${ms / 1000} s per table (aantje.queryTimeoutSeconds).`,
        ),
      ),
    Math.min(ms, MAX_TIMEOUT_MS),
  );
  timer.unref();
  return { signal: limit.signal, clear: () => clearTimeout(timer) };
}

/** Searches one table on the lane; a failure or the time limit is its outcome, a cancel rejects. */
async function searchTable(
  lane: Lane,
  table: SearchTable,
  search: TableSearch,
  signal: AbortSignal,
): Promise<TableOutcome> {
  const ref = { schema: table.schema, table: table.name };
  const limit = tableLimit(search.access, ref);
  const stop = AbortSignal.any([signal, limit.signal]);
  try {
    await rowsOf(lane, 'BEGIN TRANSACTION', [], stop);
    try {
      return await searchInTransaction(lane, ref, search, stop);
    } finally {
      // Also after a failure, which leaves the transaction aborted; first the interrupted statement must end.
      if (lane.pending === undefined || (await within(lane.pending, INTERRUPT_GRACE_MS))) {
        await lane.connection.run('ROLLBACK').catch(() => undefined);
      } else {
        lane.stuck = true;
      }
    }
  } catch (cause) {
    if (signal.aborted) throw cancelled();
    if (limit.signal.aborted) {
      return { kind: 'notSearched', reason: 'timeout', message: userMessageOf(limit.signal.reason) };
    }
    const error = cause instanceof AantjeError ? cause : dataError(cause, 'query', search.access, ref);
    return { kind: 'notSearched', reason: 'failed', message: error.userMessage };
  } finally {
    limit.clear();
  }
}

/** The lanes take the next table until none is left; tables that no lane could take any more are not searched. */
async function searchAll(
  lanes: readonly Lane[],
  tables: readonly SearchTable[],
  search: TableSearch,
  onTable: (tableId: number, outcome: TableOutcome) => void,
  signal: AbortSignal,
): Promise<void> {
  let next = 0;
  const work = async (lane: Lane): Promise<void> => {
    for (let table = tables[next]; table !== undefined && !lane.stuck; table = tables[next]) {
      next++;
      if (signal.aborted) throw cancelled();
      onTable(table.id, await searchTable(lane, table, search, signal));
    }
  };
  const ends = await Promise.allSettled(lanes.map(work));
  const failure = ends.find((end) => end.status === 'rejected');
  if (failure) throw failure.reason;
  for (const table of tables.slice(next)) {
    onTable(table.id, {
      kind: 'notSearched',
      reason: 'timeout',
      message: 'Not searched: the engine was still busy with a table that ran out of time.',
    });
  }
}

/** The text as a parameter, or on a Quack catalog as a session variable of every connection. */
async function bindText(access: DataAccess, lanes: readonly Lane[], text: string): Promise<TextBinding> {
  if (access.profile.kind !== 'quack') return { sql: '$1', values: [text] };
  for (const lane of lanes) {
    await lane.connection.run(`SET VARIABLE ${TEXT_VARIABLE} = ${quoteLiteral(text)}`);
  }
  return { sql: `getvariable(${quoteLiteral(TEXT_VARIABLE)})`, values: [] };
}

/** DuckDB compiles the pattern once before any table is read, so a mistake in it stops the search with its words. */
async function checkPattern(
  lane: Lane,
  text: TextBinding,
  access: DataAccess,
  signal: AbortSignal,
): Promise<void> {
  try {
    await rowsOf(lane, regexCheckQuery(text.sql), text.values, signal);
  } catch (cause) {
    if (signal.aborted) throw cancelled();
    throw new AantjeError(
      'QUERY_FAILED',
      `The regular expression is not valid: ${scrubbed(cause, secretsOf(access)).line}`,
    );
  }
}

/** Waits for the given-up statements, then closes the connections that the search opened. */
async function closeLanes(lanes: readonly Lane[], access: DataAccess): Promise<void> {
  for (const lane of lanes) {
    if (lane.pending !== undefined && !(await within(lane.pending, INTERRUPT_GRACE_MS))) {
      access.log?.warn('A table search that was interrupted did not end; its connection stays open.');
    }
  }
  // The first lane is the connection of the engine, which closes with it.
  for (const lane of lanes.slice(1).filter(({ pending }) => pending === undefined)) {
    try {
      lane.connection.closeSync();
    } catch (closing) {
      access.log?.warn(`A connection of Search Data did not close cleanly: ${messageOf(closing)}`);
    }
  }
}

async function searchWith(
  instance: { connect(): Promise<Duckdb.DuckDBConnection> },
  connection: Duckdb.DuckDBConnection,
  request: SearchRequest,
  onTable: (tableId: number, outcome: TableOutcome) => void,
  signal: AbortSignal,
  plain?: PlainDatabase,
): Promise<void> {
  const { access, tables, options } = request;
  const main: Lane = { connection, stuck: false };
  const lanes = [main];
  try {
    const wanted = Math.min(request.atOnce ?? TABLES_AT_ONCE, tables.length);
    while (lanes.length < wanted) lanes.push({ connection: await instance.connect(), stuck: false });
    const text = await bindText(access, lanes, options.text);
    if (options.match === 'regex') await checkPattern(main, text, access, signal);
    await searchAll(lanes, tables, { access, options, text, ...(plain ? { plain } : {}) }, onTable, signal);
  } finally {
    await closeLanes(lanes, access);
  }
}

/**
 * Searches the tables for the text at the snapshot of `access`, `atOnce` tables at a time; `onTable` gets each table's
 * outcome as it ends. `access.timeoutMs` limits the attach and each table. Rejects with `ABORTED` when `signal` fires,
 * and with the error when the lake cannot be opened or the regular expression is not valid.
 */
export async function searchTables(
  request: SearchRequest,
  onTable: (tableId: number, outcome: TableOutcome) => void,
  signal: AbortSignal,
): Promise<void> {
  const { access, tables } = request;
  const first = tables[0];
  if (first === undefined) return;
  const fail = (cause: unknown): Error =>
    cause instanceof AantjeError
      ? cause
      : dataError(cause, 'query', access, { schema: first.schema, table: first.name });
  if (access.plainDatabase) {
    // The lanes are connections of the shared database; each table has its own time limit, so the read has none.
    const lease = await access.plainDatabase();
    await withPlainConnection(
      lease,
      signal,
      { cancelledText: CANCELLED, activity: 'Search Data' },
      (connection) => searchWith(lease.database, connection, request, onTable, signal, lease.database),
      fail,
    );
    return;
  }
  await withOpenLake({
    engine: await loadEngine(),
    access,
    signal,
    setup: setupStatements(access),
    limitSetupOnly: true,
    cancelledText: CANCELLED,
    activity: 'Opening the lake for Search Data',
    use: ({ instance, connection }) => searchWith(instance, connection, request, onTable, signal),
    fail: (cause, phase) =>
      cause instanceof AantjeError
        ? cause
        : dataError(cause, phase, access, { schema: first.schema, table: first.name }),
  });
}
