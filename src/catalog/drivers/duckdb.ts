import { open } from 'node:fs/promises';
import type * as Duckdb from '@duckdb/node-api';
import { interruptRepeatedly, loadEngine } from '../../duckdb/engine';
import type { Engine } from '../../duckdb/engine';
import { AantjeError, isErrnoException, messageOf } from '../../errors';
import type { Driver, QueryOptions, Row, Value } from './driver';
import {
  catalogClosed,
  NO_ENGINE_ADVICE,
  queryFailed,
  queryLimits,
  track,
  unreadableFile,
  unsafeInteger,
} from './limits';

interface DuckdbOptions {
  /** DuckDB file that holds the `ducklake_*` tables. */
  readonly path: string;
  /** Maximum duration of one query in milliseconds. */
  readonly statementTimeoutMs?: number;
}

/** Opens the catalog file read-only; each query gets its own connection so an interrupt cannot hit another. */
export async function openDuckdb({ path, statementTimeoutMs }: DuckdbOptions): Promise<Driver> {
  await assertReadable(path);
  const engine = await loadEngine(NO_ENGINE_ADVICE);
  const instance = await engine.DuckDBInstance.create(path, {
    access_mode: 'READ_ONLY',
    // A catalog file can come from anywhere: its views must not be able to read other files or the network.
    enable_external_access: 'false',
  }).catch((cause: unknown) => {
    throw openError(path, cause);
  });
  return connectionDriver(engine, () => instance.connect(), {
    statementTimeoutMs,
    release: () => instance.closeSync(),
  });
}

/**
 * A driver whose queries each run on a connection of their own from `connect`, so that an interrupt cannot hit another
 * query; `release` runs once at `close`, after the running queries ended (the catalog file closes its instance there,
 * a `plain` database keeps its instance, which other parts of the extension use).
 */
export function connectionDriver(
  engine: Engine,
  connect: () => Promise<Duckdb.DuckDBConnection>,
  { statementTimeoutMs, release }: { readonly statementTimeoutMs?: number; readonly release?: () => void },
): Driver {
  const shutdown = new AbortController();
  const inflight = new Set<Promise<unknown>>();

  async function execute(sql: string, params: readonly Value[], signal?: AbortSignal): Promise<Row[]> {
    const { cancel, cancelled } = queryLimits(shutdown.signal, signal, statementTimeoutMs);
    if (cancel.aborted) throw cancelled();

    const connection = await connect();
    let stopInterrupt: (() => void) | undefined;
    const interrupt = (): void => {
      connection.interrupt();
      stopInterrupt ??= interruptRepeatedly(connection);
    };
    try {
      if (cancel.aborted) throw cancelled();
      cancel.addEventListener('abort', interrupt, { once: true });
      const result = await connection.run(sql, [...params]);
      try {
        return (await result.getRowObjects()).map((row) => toRow(engine, row));
      } finally {
        result.closeSync();
      }
    } catch (cause) {
      throw cancel.aborted ? cancelled() : queryError(cause);
    } finally {
      stopInterrupt?.();
      cancel.removeEventListener('abort', interrupt);
      connection.closeSync();
    }
  }

  return {
    query(sql: string, params: readonly Value[] = [], options?: QueryOptions): Promise<Row[]> {
      if (shutdown.signal.aborted) {
        return Promise.reject(catalogClosed());
      }
      return track(inflight, execute(sql, params, options?.signal));
    },
    async close(): Promise<void> {
      if (shutdown.signal.aborted) return;
      shutdown.abort();
      await Promise.allSettled(inflight);
      release?.();
    },
  };
}

// On Windows DuckDB's exclusive write handle blocks plain readers (EBUSY). Elsewhere only DuckDB sees the lock (see
// `openError`).
export async function assertReadable(path: string, writer: string = LAKE_WRITER): Promise<void> {
  let folder: boolean;
  try {
    const handle = await open(path, 'r');
    try {
      folder = (await handle.stat()).isDirectory();
    } finally {
      await handle.close();
    }
  } catch (cause) {
    const code = isErrnoException(cause) ? cause.code : undefined;
    throw code === 'EBUSY' ? lockedError(path, cause, writer) : unreadableFile(path, code, cause);
  }
  // Outside Windows a folder opens for reading too, and DuckDB would fail on it with a message of its own (#197).
  if (folder) {
    throw unreadableFile(path, 'EISDIR', undefined);
  }
}

/** Who holds a DuckLake catalog file open for writing, as the LOCKED message names it. */
const LAKE_WRITER =
  'for example a notebook or script that attached the DuckLake. Close it there (or detach the catalog)';

function lockedError(path: string, cause: unknown, writer: string): AantjeError {
  return new AantjeError(
    'LOCKED',
    `"${path}" is in use by another application that has it open for writing, ${writer}, then connect again.`,
    { cause },
  );
}

/** The error of a DuckDB file that the engine refused to open; `writer` names who may hold its lock. */
export function openError(path: string, cause: unknown, writer: string = LAKE_WRITER): AantjeError {
  const message = messageOf(cause);
  if (message.includes('Could not set lock on file')) return lockedError(path, cause, writer);
  // A SQLite file makes DuckDB load its sqlite extension, which disabled external access forbids.
  const foreign =
    message.includes('not a valid DuckDB database file') ||
    message.includes('Loading external extensions is disabled');
  return new AantjeError(
    'CONNECTION_FAILED',
    foreign
      ? `"${path}" is not a valid DuckDB database file.`
      : `Cannot open "${path}" as a DuckDB database: ${message}`,
    { cause },
  );
}

function queryError(cause: unknown): AantjeError {
  return cause instanceof AantjeError ? cause : queryFailed(messageOf(cause), cause);
}

export function toRow(engine: Engine, object: Record<string, Duckdb.DuckDBValue>): Row {
  const row: Record<string, Value> = {};
  for (const [key, value] of Object.entries(object)) {
    row[key.toLowerCase()] = toValue(engine, value);
  }
  return row;
}

function toValue(engine: Engine, value: Duckdb.DuckDBValue): Value {
  if (
    value === null ||
    typeof value === 'boolean' ||
    typeof value === 'number' ||
    typeof value === 'string'
  ) {
    return value;
  }
  if (typeof value === 'bigint') {
    const number = Number(value);
    if (!Number.isSafeInteger(number)) {
      throw unsafeInteger(value);
    }
    return number;
  }
  if (value instanceof engine.DuckDBTimestampValue || value instanceof engine.DuckDBTimestampTZValue) {
    // BigInt division truncates toward zero; before 1970 the millisecond must round down.
    const { micros } = value;
    return new Date(Number(micros / 1000n - (micros % 1000n < 0n ? 1n : 0n))).toISOString();
  }
  if (value instanceof engine.DuckDBDateValue) {
    return new Date(value.days * 86_400_000).toISOString();
  }
  if (value instanceof engine.DuckDBDecimalValue) {
    return value.toDouble();
  }
  return String(value);
}
