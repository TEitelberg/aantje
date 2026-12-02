import { readDataSettings } from '../data/access.vscode';
import { STOP_EXTENSIONS } from '../data/attach';
import { loadEngine } from './engine';

/** Runs a statement and returns its rows. */
export type RunSql = (sql: string) => Promise<unknown[][]>;

/** A DuckDB of its own that stays open until `close`; each `read` gets a connection of its own to it. */
export interface OwnEngine {
  read<T>(work: (run: RunSql) => Promise<T>): Promise<T>;
  close(): void;
}

/**
 * Opens a DuckDB of its own, with the extension directory of the SQL sessions, so that it finds what an Install command
 * put there. It runs only the statements of an optional module, never text of a document. Like the session of a lake it
 * installs and loads nothing by itself (`STOP_EXTENSIONS`, for every connection of the instance, #367); the module's own
 * `INSTALL` and `LOAD` still work. `advice` ends the sentence that tells the user the native engine is missing.
 */
export async function openOwnEngine(advice: string): Promise<OwnEngine> {
  const engine = await loadEngine(advice);
  const { extensionDirectory } = readDataSettings();
  const instance = await engine.DuckDBInstance.create(':memory:', {
    allow_persistent_secrets: 'false',
    ...(extensionDirectory ? { extension_directory: extensionDirectory } : {}),
  });
  try {
    const connection = await instance.connect();
    try {
      for (const sql of STOP_EXTENSIONS) await connection.run(sql);
    } finally {
      connection.closeSync();
    }
  } catch (error) {
    instance.closeSync();
    throw error;
  }
  return {
    async read(work) {
      const connection = await instance.connect();
      try {
        return await work(async (sql) => (await connection.runAndReadAll(sql)).getRowsJson());
      } finally {
        connection.closeSync();
      }
    },
    close: () => instance.closeSync(),
  };
}

/** Runs statements in a DuckDB of its own (`openOwnEngine`) and closes it when the work ends. */
export async function withOwnEngine<T>(advice: string, work: (run: RunSql) => Promise<T>): Promise<T> {
  const engine = await openOwnEngine(advice);
  try {
    return await engine.read(work);
  } finally {
    engine.close();
  }
}
