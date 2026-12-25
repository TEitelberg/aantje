import type * as Duckdb from '@duckdb/node-api';
import { randomUUID } from 'node:crypto';
import { dataError, secretsOf } from '../data/errors';
import { guardPlainRelation, guardRelation } from '../data/guard';
import { withPlainConnection } from '../data/plain-relation';
import { AantjeError, messageOf } from '../errors';
import { attachAll, databaseAttachment, detachAll, lakeAttachment } from '../plain/attach';
import type { PlainAttachment } from '../plain/attach';
import type { PlainDatabase } from '../plain/database';
import { maskSecrets } from '../secrets';
import type { ReadSide } from './read';

// Data Compare with a DuckDB database without DuckLake on one side (#512): the compare runs in the shared database of
// that connection, the target's when both are one, and attaches the other side for the read: a lake at the snapshot
// that its tree shows, or the file of another DuckDB connection, read-only. It detaches it after.

/** The catalogs of the two tables in the database of the compare. */
export interface PlainCompareCatalogs {
  readonly source: string;
  readonly target: string;
}

// The other side under a name of its own, so that two compares at once, or a document that attached a side, never meet.
function guestAttachment(guest: ReadSide, alias: string): PlainAttachment {
  const { profile } = guest.access;
  if (profile.kind !== 'plain') {
    return lakeAttachment(
      { access: guest.access, alias, scope: guest.dataPath, atSnapshot: true },
      guest.connectionName,
      false,
    );
  }
  if (profile.path === undefined) {
    throw new AantjeError(
      'QUERY_FAILED',
      `The database of "${guest.connectionName}" lives in memory, so no other connection can read it.`,
    );
  }
  return databaseAttachment(profile.path, alias, guest.connectionName);
}

// The check of a read of each table, as a read of one table does: in the database itself, or in what it attached.
async function guard(
  connection: Duckdb.DuckDBConnection,
  side: ReadSide,
  catalog: string,
  own: PlainDatabase | undefined,
): Promise<void> {
  const table = { schema: side.schema, table: side.table };
  if (own) {
    await guardPlainRelation(connection, table, {
      trusted: own.inMemory || side.access.viewsTrusted === true,
      catalog,
    });
  } else if (side.access.profile.kind === 'plain') {
    await guardPlainRelation(connection, table, { trusted: false, catalog });
  } else {
    await guardRelation(connection, table, side.access.snapshot, {
      trusted: false,
      storage: side.access.storage?.config,
      alias: catalog,
    });
  }
}

/**
 * Runs `use` on a connection of the shared database of the DuckDB side, the target when both are one, with the other side
 * attached, in one transaction that is rolled back after. `use` gets the catalog of each table.
 */
export async function inPlainDatabase<T>(
  source: ReadSide,
  target: ReadSide,
  signal: AbortSignal | undefined,
  use: (connection: Duckdb.DuckDBConnection, catalogs: PlainCompareCatalogs) => Promise<T>,
): Promise<T> {
  const host = target.access.plainDatabase ? target : source;
  const guest = host === target ? source : target;
  const borrow = host.access.plainDatabase;
  if (!borrow) throw new AantjeError('QUERY_FAILED', 'Neither side of the compare is a DuckDB database.');
  const same = source.connectionId === target.connectionId;
  const alias = `aantje_compare_${randomUUID().replaceAll('-', '').slice(0, 12)}`;
  const attachments = same ? [] : [guestAttachment(guest, alias)];
  const lease = await borrow();
  const { database } = lease;
  const catalogOf = (side: ReadSide): string => (same || side === host ? database.catalog : alias);
  const secrets = [...secretsOf(source.access), ...secretsOf(target.access)];
  return withPlainConnection(
    lease,
    signal,
    { cancelledText: 'Comparing the tables was cancelled.', activity: 'Comparing the tables' },
    async (connection) => {
      await attachAll(connection, attachments);
      try {
        await connection.run('BEGIN TRANSACTION');
        try {
          for (const side of [source, target]) {
            await guard(connection, side, catalogOf(side), same || side === host ? database : undefined);
          }
          return await use(connection, { source: catalogOf(source), target: catalogOf(target) });
        } finally {
          await connection.run('ROLLBACK').catch(() => undefined);
        }
      } finally {
        await detachAll(connection, attachments);
      }
    },
    (cause) =>
      dataError(new Error(maskSecrets(messageOf(cause), secrets)), 'query', host.access, {
        schema: host.schema,
        table: host.table,
      }),
  );
}
