import { randomUUID } from 'node:crypto';
import { quoteIdentifier, quoteLiteral } from '../catalog/ddl';
import { scrubbed } from '../duckdb/messages';
import { AantjeError } from '../errors';
import type { PlainDatabase } from './database';

/**
 * Copies the whole database into a new DuckDB file at `path` (Save Database As, #512): its schemas, tables with their
 * rows, views, macros, sequences, types, indexes and comments, through DuckDB's `COPY FROM DATABASE`. The file must not
 * exist: an existing one would be attached and filled. A read-only database is copied too; the copy is writable.
 */
export async function saveDatabaseCopy(database: PlainDatabase, path: string): Promise<void> {
  // ATTACH names the file for the whole database while it runs; the name is one that no user picks.
  const alias = quoteIdentifier(`aantje_copy_${randomUUID().replaceAll('-', '')}`);
  const connection = await database.connect();
  try {
    await connection.run(`ATTACH ${quoteLiteral(path)} AS ${alias} (READ_WRITE)`);
    try {
      await connection.run(`COPY FROM DATABASE ${quoteIdentifier(database.catalog)} TO ${alias}`);
    } finally {
      await connection.run(`DETACH ${alias}`).catch(() => undefined);
    }
  } catch (cause) {
    const { line } = scrubbed(cause, []);
    throw new AantjeError('QUERY_FAILED', `Cannot save the database to "${path}": ${line}`, {
      cause: new Error(line),
    });
  } finally {
    connection.closeSync();
  }
}
