import type * as Duckdb from '@duckdb/node-api';
import { quoteIdentifier } from '../catalog/ddl';
import { interruptRepeatedly } from '../duckdb/engine';
import { AantjeError } from '../errors';
import { withoutInvisible } from '../markdown';
import type { PlainLease } from '../plain/registry';
import { dataError, fileError } from './errors';
import { fileRelation, readerExtensions } from './file-read';
import type { FileRef } from './file-read';
import { guardPlainRelation } from './guard';
import type { DataAccess, TableRef } from './types';

// The reads of the data features on a DuckDB database without DuckLake (#512): each on a connection of its own of the
// connection's shared database, which ran the setup (the storage of its folders) when it opened, instead of an engine of
// its own with the lake attached.

/** How a read ends early: the text of a cancel, and the time limit with what the TIMEOUT error says. */
export interface PlainRead {
  readonly cancelledText: string;
  /** E.g. `Reading "shop.orders"`, followed by "took too long". */
  readonly activity: string;
  /** Ends the read with TIMEOUT; undefined: no limit. */
  readonly limitMs?: number;
}

/**
 * Runs `work` on a connection of its own of the shared database and closes it after; a cancel interrupts the statement
 * that runs. `fail` turns a failure of the engine into the error of the read.
 */
export async function withPlainConnection<T>(
  lease: PlainLease,
  signal: AbortSignal | undefined,
  read: PlainRead,
  work: (connection: Duckdb.DuckDBConnection) => Promise<T>,
  fail: (cause: unknown) => Error,
): Promise<T> {
  const stop = new AbortController();
  const ended = AbortSignal.any(signal ? [signal, stop.signal] : [stop.signal]);
  const error = (): AantjeError =>
    ended.reason instanceof AantjeError ? ended.reason : new AantjeError('ABORTED', read.cancelledText);
  let connection: Duckdb.DuckDBConnection | undefined;
  let stopInterrupt: (() => void) | undefined;
  const interrupt = (): void => {
    if (connection) stopInterrupt ??= interruptRepeatedly(connection);
  };
  const clock =
    read.limitMs === undefined
      ? undefined
      : setTimeout(
          () => stop.abort(new AantjeError('TIMEOUT', `${read.activity} took too long.`)),
          read.limitMs,
        );
  clock?.unref();
  ended.addEventListener('abort', interrupt, { once: true });
  try {
    if (ended.aborted) throw error();
    connection = await lease.database.connect();
    return await work(connection);
  } catch (cause) {
    if (ended.aborted) throw error();
    throw cause instanceof AantjeError ? cause : fail(cause);
  } finally {
    clearTimeout(clock);
    ended.removeEventListener('abort', interrupt);
    stopInterrupt?.();
    connection?.closeSync();
    lease.release();
  }
}

/**
 * Runs `use` on a relation in one transaction that the check of the relation starts and that is rolled back after, as a
 * read of a lake does in its own engine. `catalog` is the quoted name of the database, which takes the place of `lake`
 * in a three-part name.
 */
export function withPlainRelation<T>(
  access: DataAccess,
  lease: PlainLease,
  table: TableRef,
  signal: AbortSignal | undefined,
  use: (connection: Duckdb.DuckDBConnection, catalog: string) => Promise<T>,
  read: PlainRead,
): Promise<T> {
  const { database } = lease;
  // A table of another database attached to it names that database (#552).
  const catalog = table.catalog ?? database.catalog;
  return withPlainConnection(
    lease,
    signal,
    read,
    async (connection) => {
      await connection.run('BEGIN TRANSACTION');
      try {
        // A database in memory holds only what the user made in this window: its views need no trust. An attached one
        // can come from anywhere.
        await guardPlainRelation(connection, table, {
          trusted: (database.inMemory && table.catalog === undefined) || access.viewsTrusted === true,
          catalog,
        });
        return await use(connection, quoteIdentifier(catalog));
      } finally {
        await connection.run('ROLLBACK').catch(() => undefined);
      }
    },
    (cause) => dataError(cause, 'query', access, table),
  );
}

/** Runs `use` on a file of the Files folder, with the reader of its kind on its path as `relation` (Preview File). */
export function withPlainFile<T>(
  access: DataAccess,
  lease: PlainLease,
  file: FileRef,
  signal: AbortSignal | undefined,
  use: (connection: Duckdb.DuckDBConnection, relation: string) => Promise<T>,
): Promise<T> {
  const name = withoutInvisible(file.name);
  return withPlainConnection(
    lease,
    signal,
    { cancelledText: `Reading "${name}" was cancelled.`, activity: `Reading "${name}"` },
    async (connection) => {
      // The extension of the reader loads for the whole database; DuckDB loads it once.
      for (const sql of readerExtensions(file.kind)) await connection.run(sql);
      return use(connection, fileRelation(file));
    },
    (cause) => fileError(cause, 'query', access, file.name),
  );
}
