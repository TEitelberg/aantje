import type { DataAccess } from '../data/types';
import { addOnRefusal, addOnSecrets, applyAddOns } from '../sql/editor-session';
import type { SessionAddOn } from '../sql/editor-session';
import { openPlainSession } from '../sql/plain-session';
import { openSqlSession } from '../sql/session';
import type { SqlSession } from '../sql/session';

/**
 * The read-only session of a connection for the MCP tools that run a statement. The optional modules add to it as to a
 * session of the SQL editor (#170): their statements run once the session is open, a failed one ends only its add-on,
 * and their secrets are masked from the start. With `restrictFiles` the files that the session may read are those of the
 * lake: DuckDB refuses the rest (#458); the tools ask for it while they hand out no rows (`aantje.mcp.maxRows` is 0).
 */
export async function openMcpSession(
  access: DataAccess,
  addOns: readonly SessionAddOn[],
  signal: AbortSignal,
  restrictFiles = false,
): Promise<SqlSession> {
  const session = await openSqlSession({
    access,
    mode: 'read-only',
    signal,
    ...addOnSecrets(addOns),
    ...addOnRefusal(addOns),
    moduleCatalogs: addOns.flatMap((addOn) => addOn.catalogs ?? []),
  });
  await applyAddOns(session, addOns);
  // After the extensions and the add-ons, which load files: from here the engine itself refuses every file and URL but the
  // data of the lake, whatever the statement names (#458).
  if (restrictFiles) await session.restrictFiles();
  return session;
}

/**
 * The session of the MCP tools on a DuckDB connection without DuckLake (#512): two connections of the connection's shared
 * database, as a SQL editor has. The database belongs to the explorer and the editors too, so the session can neither be
 * read-only on its own nor refuse files (`restrictFiles` would refuse them in every editor): the tools run only a statement
 * that reads, check what it reaches, and refuse to run while `aantje.mcp.maxRows` is 0. No module adds to it.
 */
export async function openMcpPlainSession(access: DataAccess, invalidated: () => void): Promise<SqlSession> {
  if (!access.plainDatabase) throw new Error('The DuckDB database of the connection is not there.');
  return openPlainSession({ lease: await access.plainDatabase(), invalidated });
}
