import type { ConnectionProfile, LakeProfile, PlainProfile } from '../connections/profile';
import { AantjeError } from '../errors';
import type { PlainLease } from '../plain/registry';
import type { Driver } from './drivers/driver';
import type { CatalogInfo, CatalogReader } from './model';
import { createCatalogReader } from './reader';

interface OpenOptions {
  /** Password of a PostgreSQL profile or token of a Quack one; it lives in secret storage, never in the profile. */
  readonly password?: string;
  /** Location of `sql-wasm.wasm`, which the SQLite driver needs. */
  readonly wasmPath: string;
  /** Maximum duration of one query in milliseconds (DuckDB, PostgreSQL and Quack). */
  readonly statementTimeoutMs?: number;
  /** DuckDB `extension_directory` for the quack extension (setting `aantje.duckdb.extensionDirectory`). */
  readonly extensionDirectory?: string;
  /**
   * The database of a `plain` profile: the shared one of the connection (`PlainDatabases.acquire`), or one for a test
   * (`borrow`), which the reader gives back when it closes. A `plain` profile cannot open without it.
   */
  readonly plainDatabase?: (profile: PlainProfile) => Promise<PlainLease>;
}

/** A catalog that passed the check: the reader, which owns the connection, and what the check read. */
export interface OpenedCatalog {
  readonly reader: CatalogReader;
  readonly info: CatalogInfo;
}

/**
 * Opens a profile's catalog and checks it is a supported DuckLake catalog; the caller gets the result of the check
 * and need not ask again. Failures close the connection and never contain the password.
 */
export async function openCatalog(profile: ConnectionProfile, options: OpenOptions): Promise<OpenedCatalog> {
  if (profile.kind === 'plain') {
    return openPlainCatalog(profile, options);
  }
  let driver: Driver | undefined;
  try {
    driver = await openDriver(profile, options);
    const reader = createCatalogReader(driver);
    return { reader, info: await reader.info() };
  } catch (error) {
    await driver?.close().catch(() => undefined);
    throw error instanceof AantjeError
      ? error
      : new AantjeError(
          'CONNECTION_FAILED',
          'Could not open the catalog. See the "aantje" output channel for details.',
          {
            cause: error,
          },
        );
  }
}

/**
 * A DuckDB database without DuckLake (#512): a reader on connections of its shared database, which stays open when the
 * reader closes. There is no version to check.
 */
async function openPlainCatalog(profile: PlainProfile, options: OpenOptions): Promise<OpenedCatalog> {
  if (!options.plainDatabase) {
    throw new AantjeError(
      'CONNECTION_FAILED',
      `The DuckDB database "${profile.name}" cannot be opened here.`,
    );
  }
  const { database, release } = await options.plainDatabase(profile);
  try {
    const [{ connectionDriver }, { createPlainReader }] = await Promise.all([
      import('./drivers/duckdb'),
      import('../plain/reader'),
    ]);
    const driver = connectionDriver(database.engine, () => database.connect(), {
      statementTimeoutMs: options.statementTimeoutMs,
      release,
    });
    const reader = createPlainReader(driver, database);
    return { reader, info: await reader.info() };
  } catch (error) {
    release();
    throw error;
  }
}

// Imported on demand so the native DuckDB binding and `pg` load only when used.
async function openDriver(profile: LakeProfile, options: OpenOptions): Promise<Driver> {
  switch (profile.kind) {
    case 'sqlite': {
      const { openSqlite } = await import('./drivers/sqlite');
      return openSqlite({ path: profile.path, wasmPath: options.wasmPath });
    }
    case 'duckdb': {
      const { openDuckdb } = await import('./drivers/duckdb');
      return openDuckdb({ path: profile.path, statementTimeoutMs: options.statementTimeoutMs });
    }
    case 'postgres': {
      const { openPostgres } = await import('./drivers/postgres');
      return openPostgres({
        host: profile.host,
        port: profile.port,
        database: profile.database,
        user: profile.user,
        password: options.password,
        ssl: profile.ssl,
        metadataSchema: profile.metadataSchema,
        statementTimeoutMs: options.statementTimeoutMs,
      });
    }
    case 'quack': {
      const { openQuack } = await import('./drivers/quack');
      return openQuack({
        host: profile.host,
        port: profile.port,
        token: options.password,
        ssl: profile.ssl,
        fingerprint: profile.fingerprint,
        statementTimeoutMs: options.statementTimeoutMs,
        extensionDirectory: options.extensionDirectory,
      });
    }
  }
}
