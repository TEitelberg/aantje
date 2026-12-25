import { DEFAULT_MAX_ROWS } from '../data/settings';
import { attachAll, detachFrom } from '../plain/attach';
import type { PlainAttachment } from '../plain/attach';
import type { PlainLease } from '../plain/registry';
import { LiveSession } from './session';
import type { SqlSession } from './session';

export interface PlainSessionOptions {
  /** The shared database of the connection; `release` gives it back when the session closes. */
  readonly lease: PlainLease;
  readonly maxRows?: number;
  /** DuckDB invalidated the database after a fatal error: it must close, so that the next session opens it again. */
  readonly invalidated?: () => void;
  /**
   * Catalogs the document needs besides the database (the other side of Copy to Connection or of Data Compare): attached
   * when the session opens, detached when it closes.
   */
  readonly attachments?: readonly PlainAttachment[];
}

/**
 * The session of a SQL document on a DuckDB database without DuckLake (#512): two connections of the connection's shared
 * database, so that the explorer and the other editors see what the session commits at once. It runs no setup, the
 * database ran it when it opened, and its mode is the database's: read-only when the connection is. A run never asks for
 * a commit message, as there is no DuckLake to write it to.
 */
export async function openPlainSession(options: PlainSessionOptions): Promise<SqlSession> {
  const { database, release } = options.lease;
  const attachments = options.attachments ?? [];
  const opened: { closeSync(): void }[] = [];
  let attached = false;
  try {
    const connection = await database.connect();
    opened.push(connection);
    await attachAll(connection, attachments);
    attached = true;
    const parser = await database.connect();
    opened.push(parser);
    return new LiveSession({
      engine: database.engine,
      mode: database.readOnly ? 'read-only' : 'read-write',
      maxRows: options.maxRows ?? DEFAULT_MAX_ROWS,
      connection,
      parser,
      secrets: attachments.flatMap(({ secrets }) => secrets),
      moduleCatalogs: [],
      shared: {
        release: (invalidated) => {
          const done = (): void => {
            release();
            if (invalidated) options.invalidated?.();
          };
          if (invalidated) return done();
          return detachFrom(database, attachments).finally(done);
        },
      },
    });
  } catch (error) {
    if (attached) await detachFrom(database, attachments);
    for (const connection of opened) connection.closeSync();
    release();
    throw error;
  }
}
