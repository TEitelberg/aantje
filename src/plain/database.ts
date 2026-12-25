import { stat } from 'node:fs/promises';
import type * as Duckdb from '@duckdb/node-api';
import { assertReadable, openError } from '../catalog/drivers/duckdb';
import { NO_ENGINE_ADVICE } from '../catalog/drivers/limits';
import type { PlainProfile } from '../connections/profile';
import { openingSignature } from '../connections/profile';
import { STOP_EXTENSIONS } from '../data/attach';
import { secretsOf } from '../data/errors';
import { startRenewal, tokenRenewals } from '../data/renewal';
import type { DataAccess } from '../data/types';
import { instanceOptions, removeTemporaryFiles } from '../data/instance';
import { loadEngine } from '../duckdb/engine';
import type { Engine } from '../duckdb/engine';
import { scrubbed } from '../duckdb/messages';
import type { ResolvedStorage } from '../storage/config';
import { storageExtensions, storageSecretStatement } from '../storage/statements';
import { AantjeError, isErrnoException } from '../errors';
import type { Logger } from '../log';

// The one DuckDB of a `plain` connection (#512): the tree, every SQL editor, the data features and the MCP tools of
// the connection take connections of their own from it, so that what one of them creates the others see at once, and a
// database in memory lives as long as the connection is connected. See docs/en/plain-duckdb.md.

/** Who may hold a database file open for writing, as the LOCKED message names it. */
const DATABASE_WRITER =
  'for example the DuckDB CLI, a notebook or another window of the editor that has it open. Close it there';

export interface PlainOpenOptions {
  /** DuckDB `extension_directory`; undefined keeps the DuckDB default. */
  readonly extensionDirectory?: string;
  /**
   * Statements that run once, before the extensions are switched off: the storage extensions and the secret of folders
   * of the Files folder on a storage. They may hold secrets and are never logged.
   */
  readonly setup?: readonly string[];
  /** The secret values in `setup`, masked in what a failure of it says. */
  readonly secrets?: readonly string[];
  /** Creates the file when it is missing (Create New DuckDB Database, the demo); else a missing file fails. */
  readonly create?: boolean;
}

export interface PlainDatabase {
  /** The profile it was opened for; `signature` is its `openingSignature`. */
  readonly profile: PlainProfile;
  readonly signature: string;
  /** The name DuckDB gives the database: the stem of the file up to its first dot, or `memory`. */
  readonly catalog: string;
  /** Opened with `access_mode = READ_ONLY`: every statement that writes to it fails in DuckDB. */
  readonly readOnly: boolean;
  readonly inMemory: boolean;
  /** `version()` of the engine, e.g. `v2.0.1`. */
  readonly version: string;
  readonly engine: Engine;
  /** A connection of its own; the caller closes it (`closeSync`). `close` closes the ones still open. */
  connect(): Promise<Duckdb.DuckDBConnection>;
  /**
   * Counts the reads of the catalog: each open of the tree's reader takes the next number as its snapshot, so that what
   * is cached by snapshot (the catalog of the SQL editor, the dependency graph) is read again after a refresh.
   */
  nextGeneration(): number;
  readonly closed: boolean;
  /** Called once when the database closes. */
  onDidClose(listener: () => void): { dispose(): void };
  /** Closes the connections that are still open and the instance, which releases the file. Idempotent. */
  close(): void;
}

/** Opens the database of a `plain` profile: its file, or a database in memory without a path. */
export async function openPlainDatabase(
  profile: PlainProfile,
  options: PlainOpenOptions = {},
): Promise<PlainDatabase> {
  const { path } = profile;
  if (path !== undefined) {
    await checkFile(path, options.create === true);
  }
  const engine = await loadEngine(NO_ENGINE_ADVICE);
  const readOnly = path !== undefined && profile.readOnly === true;
  const engineOptions = instanceOptions(options);
  const instance = await engine.DuckDBInstance.create(path ?? ':memory:', {
    ...engineOptions,
    ...(readOnly ? { access_mode: 'READ_ONLY' } : {}),
  }).catch((cause: unknown) => {
    removeTemporaryFiles(engineOptions);
    throw path === undefined
      ? new AantjeError('CONNECTION_FAILED', `Cannot open a DuckDB database in memory: ${String(cause)}`, {
          cause,
        })
      : openError(path, cause, DATABASE_WRITER);
  });
  const open = new Set<Duckdb.DuckDBConnection>();
  let catalog: string;
  let version: string;
  try {
    const first = await instance.connect();
    try {
      for (const sql of [...(options.setup ?? []), ...STOP_EXTENSIONS]) await first.run(sql);
      const row = (await first.runAndReadAll('SELECT current_database(), version()')).getRows()[0];
      catalog = String(row?.[0]);
      version = String(row?.[1]);
    } finally {
      first.closeSync();
    }
  } catch (cause) {
    instance.closeSync();
    removeTemporaryFiles(engineOptions);
    const { line } = scrubbed(cause, options.secrets ?? []);
    throw new AantjeError(
      'CONNECTION_FAILED',
      `Cannot prepare the DuckDB database "${profile.name}": ${line}`,
      {
        cause: new Error(line),
      },
    );
  }

  let closed = false;
  let generation = 0;
  const listeners = new Set<() => void>();
  return {
    profile,
    signature: openingSignature(profile),
    catalog,
    readOnly,
    inMemory: path === undefined,
    version,
    engine,
    async connect() {
      if (closed) throw databaseClosed(profile);
      const connection = await instance.connect();
      open.add(connection);
      // The tree takes a connection per query: one that its holder closed leaves the set at once.
      const closeSync = connection.closeSync.bind(connection);
      connection.closeSync = () => {
        open.delete(connection);
        closeSync();
      };
      return connection;
    },
    nextGeneration: () => ++generation,
    get closed() {
      return closed;
    },
    onDidClose(listener) {
      listeners.add(listener);
      return { dispose: () => void listeners.delete(listener) };
    },
    close() {
      if (closed) return;
      closed = true;
      // Open connections keep the instance and its file alive: they are closed first (closing one twice is harmless).
      for (const connection of open) {
        try {
          connection.interrupt();
          connection.closeSync();
        } catch {
          // Closed already.
        }
      }
      open.clear();
      instance.closeSync();
      removeTemporaryFiles(engineOptions);
      for (const listener of [...listeners]) listener();
      listeners.clear();
    },
  };
}

/**
 * What a database runs once for the storage of its folders (#512): the extensions of the storage and its one secret,
 * so that the Files folder, the SQL editor and the data features read the folders on it alike.
 */
function storageSetup(storage: ResolvedStorage | undefined): string[] {
  if (!storage) return [];
  const secret = storageSecretStatement(storage);
  return [...storageExtensions(storage), ...(secret === undefined ? [] : [secret])];
}

/**
 * Opens the database of a connection with the sign-in to the storage of its folders, which the access of the
 * connection gives when it opens. An Entra token of that sign-in is replaced while the database stays open (#559).
 */
export function openerWith(
  access: (profile: PlainProfile) => Promise<DataAccess>,
  extensionDirectory: () => string | undefined,
  log?: Pick<Logger, 'warn'>,
  renewalMs?: number,
): (profile: PlainProfile, options?: Pick<PlainOpenOptions, 'create'>) => Promise<PlainDatabase> {
  return async (profile, options) => {
    const data = await access(profile);
    const secrets = secretsOf(data);
    const database = await openPlainDatabase(profile, {
      ...options,
      extensionDirectory: extensionDirectory(),
      setup: storageSetup(data.storage),
      secrets,
    });
    keepTokenFresh(database, data, secrets, log, renewalMs);
    return database;
  };
}

// The azure extension never renews an access token: like a SQL session of a lake, the database replaces the secret of
// its storage from time to time, else its folders cannot be read any more after about an hour (#559). A connection of
// its own runs the statement, as secrets belong to the instance; the renewal ends when the database closes.
function keepTokenFresh(
  database: PlainDatabase,
  data: DataAccess,
  secrets: string[],
  log: Pick<Logger, 'warn'> | undefined,
  intervalMs: number | undefined,
): void {
  const renewals = tokenRenewals(data, secrets, async (sql) => {
    const connection = await database.connect();
    try {
      await connection.run(sql);
    } finally {
      connection.closeSync();
    }
  });
  if (renewals.length === 0) return;
  const timer = startRenewal(
    renewals,
    (error) => {
      // A round that was under way when the database closed has nothing left to renew.
      if (database.closed) return;
      log?.warn(
        `The token of the DuckDB database "${database.profile.name}" could not be renewed: ${scrubbed(error, secrets).line}`,
      );
    },
    intervalMs,
  );
  database.onDidClose(() => clearInterval(timer));
}

/** The error of a use after `close`. */
export const databaseClosed = (profile: Pick<PlainProfile, 'name'>): AantjeError =>
  new AantjeError('CONNECTION_FAILED', `The DuckDB database "${profile.name}" is closed. Connect again.`);

// A missing file is refused unless it is to be created: DuckDB would create an empty database at a mistyped path.
async function checkFile(path: string, create: boolean): Promise<void> {
  try {
    await stat(path);
  } catch (cause) {
    if (create && isErrnoException(cause) && cause.code === 'ENOENT') return;
    throw new AantjeError(
      'FILE_NOT_FOUND',
      isErrnoException(cause) && cause.code === 'ENOENT'
        ? `The DuckDB database "${path}" does not exist. Edit Connection can create a new one there.`
        : `Cannot read "${path}": ${isErrnoException(cause) ? cause.code : String(cause)}.`,
      { cause },
    );
  }
  await assertReadable(path, DATABASE_WRITER);
}
