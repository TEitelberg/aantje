import { quoteIdentifier, quoteLiteral } from '../catalog/ddl';
import type { Engine } from '../duckdb/engine';
import { maskSecrets } from '../secrets';
import type { IcebergName } from './copy';
import { ICEBERG, icebergCheckSetup } from './statements';
import type { IcebergFact } from './status';
import type { IcebergTarget } from './target';

// What the Iceberg catalog says about the copied tables, read through DuckDB's iceberg extension (#477): the same secret
// and ATTACH as a sync, read-only, one answer of the catalog per table. Free of the VS Code API.

const PARALLEL = 8;

export interface FactsDeps {
  /** The native engine (`loadEngine`). */
  readonly engine: Engine;
  /** The extension directory of the SQL sessions, where a sync installed httpfs and iceberg. */
  readonly extensionDirectory?: string;
  /**
   * The message of the catalog when it lists the table but cannot read its metadata (Iceberg's `NotFoundException`),
   * undefined for any other answer. The extension's error does not carry the type of the catalog's error.
   */
  readonly lost: (table: IcebergName) => Promise<string | undefined>;
}

/** Reads the facts of the tables of one target; the same signature for a test that reads them from elsewhere. */
export type FactsReader = (
  target: IcebergTarget,
  secret: string | undefined,
  tables: readonly { readonly schema: string; readonly table: string }[],
) => Promise<{ readonly facts: Map<string, IcebergFact>; readonly error?: string }>;

/**
 * The statement that reads the current snapshot and the snapshot log of one table from the answer of the catalog: the
 * ids as text, because they are 64 bit, read by DuckDB from the JSON and never by `JSON.parse`. One request per table.
 */
export function factQuery(table: IcebergName): string {
  const name = `${ICEBERG}.${quoteIdentifier(table.namespace)}.${quoteIdentifier(table.name)}`;
  return `SELECT json_extract_string(m, '$."current-snapshot-id"'), json_extract_string(m, '$."snapshot-log"[*]."snapshot-id"') FROM (SELECT CAST(metadata AS JSON) AS m FROM iceberg_load_table_response(${quoteLiteral(name)}))`;
}

/** Why the catalog of the target cannot be asked without a sign-in that is missing, or undefined. */
function signInProblem(target: IcebergTarget, secret: string | undefined): string | undefined {
  if (target.signIn === 'none' || secret !== undefined) return undefined;
  return target.signIn === 'entra'
    ? 'Not signed in with your Microsoft account. Sync to Iceberg signs in.'
    : 'No sign-in is stored for this target. Sync to Iceberg asks for it.';
}

/** A row of `factQuery`: the current snapshot (none: absent or -1) and the ids of the snapshot log. */
function factOf(row: readonly unknown[] | undefined): IcebergFact {
  const [current, log] = row ?? [];
  const id = typeof current === 'string' && current !== '-1' ? current : undefined;
  return {
    kind: 'table',
    current: id,
    log: Array.isArray(log) ? log.filter((entry): entry is string => typeof entry === 'string') : [],
  };
}

/**
 * Asks the catalog of the target, in a DuckDB of its own, for the current snapshot and the snapshot log of each table;
 * no write. A failure that hits every table (no sign-in, the sign-in is refused, the catalog cannot be reached, the
 * extensions cannot be loaded) is returned as `error`; one that hits a table is the fact of that table.
 */
export async function readIcebergFacts(
  target: IcebergTarget,
  secret: string | undefined,
  tables: readonly { readonly schema: string; readonly table: string }[],
  deps: FactsDeps,
): Promise<{ readonly facts: Map<string, IcebergFact>; readonly error?: string }> {
  const facts = new Map<string, IcebergFact>();
  const hidden = secret === undefined ? [] : [secret];
  const said = (cause: unknown): string =>
    maskSecrets((cause instanceof Error ? cause.message : String(cause)).split('\n')[0] ?? '', hidden).slice(
      0,
      500,
    );
  const missing = signInProblem(target, secret);
  if (missing !== undefined) return { facts, error: missing };
  let instance: Awaited<ReturnType<Engine['DuckDBInstance']['create']>>;
  try {
    instance = await deps.engine.DuckDBInstance.create(':memory:', {
      allow_persistent_secrets: 'false',
      ...(deps.extensionDirectory ? { extension_directory: deps.extensionDirectory } : {}),
    });
  } catch (cause) {
    return { facts, error: said(cause) };
  }
  try {
    const setup = await instance.connect();
    try {
      for (const sql of icebergCheckSetup(target, secret)) await setup.run(sql);
    } catch (cause) {
      return { facts, error: said(cause) };
    } finally {
      setup.closeSync();
    }
    const queue = [...tables];
    const worker = async (): Promise<void> => {
      const connection = await instance.connect();
      try {
        for (let next = queue.shift(); next !== undefined; next = queue.shift()) {
          const table: IcebergName = { namespace: next.schema, name: next.table };
          try {
            const [row] = (await connection.runAndReadAll(factQuery(table))).getRowsJson();
            facts.set(`${next.schema}.${next.table}`, factOf(row));
          } catch (cause) {
            const message = said(cause);
            // DuckDB's own words for a table and for a namespace that the catalog does not have; an answer of the
            // catalog (`HTTP Error: ...`) may say "does not exist" of a file or a bucket.
            const fact: IcebergFact = /^Catalog Error:.*does not exist/i.test(message)
              ? { kind: 'missing' }
              : await deps.lost(table).then(
                  (lost) => (lost === undefined ? { kind: 'error', message } : { kind: 'missing', lost }),
                  () => ({ kind: 'error', message }),
                );
            facts.set(`${next.schema}.${next.table}`, fact);
          }
        }
      } finally {
        connection.closeSync();
      }
    };
    await Promise.all(Array.from({ length: Math.min(PARALLEL, queue.length) }, worker));
    return { facts };
  } finally {
    instance.closeSync();
  }
}
