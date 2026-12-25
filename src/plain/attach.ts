import type * as Duckdb from '@duckdb/node-api';
import { quoteIdentifier, quoteLiteral } from '../catalog/ddl';
import { lakeAttachStatements, lakeDetach } from '../data/attach';
import type { AttachedLake } from '../data/attach';
import { secretsOf } from '../data/errors';
import { scrubbed } from '../duckdb/messages';
import { AantjeError } from '../errors';
import type { PlainDatabase } from './database';

// Another catalog in the shared database of a DuckDB connection without DuckLake (#512): a lake, or the file of another
// such connection, for Copy to Connection and Data Compare. ATTACH belongs to the database, not to one of its
// connections: every editor of the connection sees the catalog until it is detached, and an alias is there only once.

/** A catalog that a document or a read attaches to the shared database, and what removes it again. */
export interface PlainAttachment {
  /** The name of the catalog in the database. */
  readonly alias: string;
  /** What the message of a failure calls it: the connection's name. */
  readonly connectionName: string;
  /** Run in order; they may hold secrets and are never logged. */
  readonly attach: readonly string[];
  readonly detach: readonly string[];
  /** What a message of the engine is masked of. */
  readonly secrets: readonly string[];
}

/** A lake under its alias with secrets of its own names, read-only unless `writable` (`lakeAttachStatements`). */
export const lakeAttachment = (
  lake: AttachedLake,
  connectionName: string,
  writable: boolean,
): PlainAttachment => ({
  alias: lake.alias,
  connectionName,
  attach: lakeAttachStatements(lake, writable),
  detach: lakeDetach(lake.alias),
  secrets: secretsOf(lake.access),
});

/**
 * The file of another DuckDB connection, read-only. DuckDB refuses it while another database of this window has it
 * open read/write (`plainSourceProblem`).
 */
export const databaseAttachment = (path: string, alias: string, connectionName: string): PlainAttachment => ({
  alias,
  connectionName,
  attach: [`ATTACH ${quoteLiteral(path)} AS ${quoteIdentifier(alias)} (READ_ONLY)`],
  detach: [`DETACH DATABASE IF EXISTS ${quoteIdentifier(alias)}`],
  secrets: [],
});

/**
 * Why the database of another DuckDB connection cannot be read in this one: one in memory lives only in its own
 * database, and DuckDB opens a file that this window holds read/write nowhere else. Undefined: it can be attached.
 */
export function plainSourceProblem(
  name: string,
  facts: { readonly inMemory: boolean; readonly heldWritable: boolean },
): string | undefined {
  if (facts.inMemory) {
    return `The database of "${name}" lives in memory, so no other connection can read it. Save Database As... writes it into a file.`;
  }
  if (facts.heldWritable) {
    return `"${name}" holds its file read/write, so no other connection can read it. Disconnect it, or make it read-only.`;
  }
  return undefined;
}

/**
 * Attaches the catalogs on `connection`, one after the other. A failure detaches what ran before it and ends in an
 * error without secrets; an alias that the database has already (another document attached it) is refused by name.
 */
export async function attachAll(
  connection: Duckdb.DuckDBConnection,
  attachments: readonly PlainAttachment[],
): Promise<void> {
  const done: PlainAttachment[] = [];
  try {
    for (const attachment of attachments) {
      const taken = await connection.runAndReadAll(
        `SELECT 1 FROM duckdb_databases() WHERE database_name = ${quoteLiteral(attachment.alias)}`,
      );
      if (taken.currentRowCount > 0) {
        throw new AantjeError(
          'QUERY_FAILED',
          `The database has a catalog "${attachment.alias}" attached already, by another SQL document of the connection. Close that document, or run DETACH ${quoteIdentifier(attachment.alias)}, and try again.`,
        );
      }
      done.push(attachment);
      for (const statement of attachment.attach) await connection.run(statement);
    }
  } catch (cause) {
    await detachAll(connection, done);
    if (cause instanceof AantjeError) throw cause;
    const failed = done.at(-1);
    const { line } = scrubbed(
      cause,
      attachments.flatMap(({ secrets }) => secrets),
    );
    throw new AantjeError(
      'CONNECTION_FAILED',
      `Cannot attach "${failed?.connectionName ?? ''}" to the DuckDB database: ${line}`,
      { cause: new Error(line) },
    );
  }
}

/** Detaches the catalogs and drops their secrets; what fails is left, the database drops it when it closes. */
export async function detachAll(
  connection: Duckdb.DuckDBConnection,
  attachments: readonly PlainAttachment[],
): Promise<void> {
  for (const attachment of [...attachments].reverse()) {
    for (const statement of attachment.detach) await connection.run(statement).catch(() => undefined);
  }
}

/** `detachAll` on a connection of its own, for a session whose connections closed; nothing once the database closed. */
export async function detachFrom(
  database: Pick<PlainDatabase, 'connect' | 'closed'>,
  attachments: readonly PlainAttachment[],
): Promise<void> {
  if (attachments.length === 0 || database.closed) return;
  const connection = await database.connect().catch(() => undefined);
  if (!connection) return;
  try {
    await detachAll(connection, attachments);
  } finally {
    connection.closeSync();
  }
}
