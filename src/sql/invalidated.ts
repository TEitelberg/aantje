import type * as Duckdb from '@duckdb/node-api';
import { messageOf } from '../errors';

// What DuckDB answers to every statement once a fatal error (INTERNAL or FATAL) invalidated its database (`ValidChecker`).
const INVALIDATED = /database has been invalidated because of a previous fatal error/;
// The first error after which the database may be invalidated: the INTERNAL and FATAL errors of the engine.
const FATAL = /^(INTERNAL|FATAL) Error/;

/** What a session says to a statement after its database was invalidated: it runs nothing more. */
export const INVALIDATED_SESSION =
  'DuckDB invalidated the database of this SQL session after a fatal error, so the session runs nothing more.';

/** What the editor tells the user when it ends the session of a document; `lost`: a transaction was open and goes with it. */
export const endedNotice = (document: string, lost: boolean): string =>
  `DuckDB invalidated the database of the SQL session of ${document} after a fatal error, so aantje ended the session. The next run opens a new one.${lost ? ' The open transaction was lost with it.' : ''}`;

/**
 * Whether DuckDB invalidated the database of the connection, after a failure with the text `error`. Only the engine knows,
 * and it is asked only after an INTERNAL or FATAL error: after an ordinary one a profiler that is on would profile the
 * question.
 */
export async function invalidatedBy(connection: Duckdb.DuckDBConnection, error: string): Promise<boolean> {
  return FATAL.test(error) && (await refusal(connection))?.invalidated === true;
}

/** Asks the engine with a cheap statement: undefined when it answers, else what it says and whether its database is gone. */
export async function refusal(
  connection: Duckdb.DuckDBConnection,
): Promise<{ readonly text: string; readonly invalidated: boolean } | undefined> {
  try {
    await connection.run('SELECT 1');
  } catch (cause) {
    const text = messageOf(cause);
    return { text, invalidated: INVALIDATED.test(text) };
  }
  return undefined;
}
