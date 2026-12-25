import { mkdir, rename, rm } from 'node:fs/promises';
import { join } from 'node:path';
import type * as Duckdb from '@duckdb/node-api';
import { quoteIdentifier, quoteLiteral } from '../catalog/ddl';
import { NO_ENGINE_ADVICE } from '../catalog/drivers/limits';
import { STOP_EXTENSIONS } from '../data/attach';
import { instanceOptions, removeTemporaryFiles } from '../data/instance';
import { loadEngine } from '../duckdb/engine';
import queries from './demo-queries.sql';
import lakeQueries from './ducklake-queries.sql';
import lakeScript from './ducklake-shop.sql';
import script from './oog-shop.sql';

// The demos (#512, #547): the Oog Shop as a DuckDB database without DuckLake and as a DuckLake whose catalog is a DuckDB
// file, built by the bundled DuckDB from SQL scripts of the extension into the global storage, so that nothing binary
// ships and Reset gives the same rows again.

/** Where the demo lies in its folder: the database file and the folder of files that its connection reads. */
export interface DemoPaths {
  readonly folder: string;
  readonly database: string;
  readonly files: string;
}

export function demoPaths(folder: string): DemoPaths {
  return { folder, database: join(folder, 'oog-shop.duckdb'), files: join(folder, 'files') };
}

/** The SQL document that the demo opens with: queries of the tables, the views, the macros and the files. */
export function demoQueries(paths: DemoPaths): string {
  // The marker stands inside string literals; DuckDB takes forward slashes on Windows too.
  return queries.replaceAll('FILES_FOLDER', paths.files.replaceAll('\\', '/').replaceAll("'", "''"));
}

/** The files that the build writes from the database, each in another format, for Preview File and the import. */
function fileStatements(files: string): string[] {
  const at = (name: string) => quoteLiteral(join(files, name).replaceAll('\\', '/'));
  return [
    `COPY (SELECT *, strftime(order_date, '%Y-%m') AS order_month FROM shop.orders ORDER BY order_id) TO ${at('orders')} (FORMAT parquet, PARTITION_BY (order_month))`,
    `COPY (SELECT customer_id, first_name, last_name, email, segment, address.city AS city, address.country AS country, signed_up FROM shop.customers ORDER BY customer_id) TO ${at('customers.csv')} (FORMAT csv, HEADER)`,
    `COPY (FROM shop.products ORDER BY product_id) TO ${at('products.jsonl')} (FORMAT json)`,
    `COPY (FROM shop.returns ORDER BY return_id) TO ${at('returns.csv.gz')} (FORMAT csv, HEADER, COMPRESSION gzip)`,
  ];
}

/**
 * Builds the demo into `folder` and replaces what was there. It builds into a folder next to it first, so that a failed
 * build keeps the old demo. The database of the demo connection must be closed: the engine opens a file once.
 */
export async function buildDemo(folder: string, extensionDirectory?: string): Promise<DemoPaths> {
  const building = demoPaths(`${folder}.building`);
  await rm(building.folder, { recursive: true, force: true });
  await mkdir(building.files, { recursive: true });
  const engine = await loadEngine(NO_ENGINE_ADVICE);
  const options = instanceOptions({ extensionDirectory });
  try {
    const instance = await engine.DuckDBInstance.create(building.database, options);
    try {
      const connection = await instance.connect();
      try {
        // The script needs no extension: Parquet and JSON are built into the engine.
        for (const sql of STOP_EXTENSIONS) await connection.run(sql);
        await connection.run(script);
        for (const sql of fileStatements(building.files)) await connection.run(sql);
        await connection.run('CHECKPOINT');
      } finally {
        connection.closeSync();
      }
    } finally {
      instance.closeSync();
    }
  } catch (error) {
    await rm(building.folder, { recursive: true, force: true }).catch(() => undefined);
    throw error;
  } finally {
    removeTemporaryFiles(options);
  }
  await rm(folder, { recursive: true, force: true });
  await rename(building.folder, folder);
  return demoPaths(folder);
}

/** The catalog file of the DuckLake demo in its folder; DuckLake keeps the data files next to it, in `<catalog>.files`. */
export function lakeDemoCatalog(folder: string): string {
  return join(folder, 'oog-shop.ducklake');
}

/** The SQL document that the DuckLake demo opens with: snapshots, time travel, changes, files and the reports. */
export const LAKE_DEMO_QUERIES: string = lakeQueries;

/**
 * Builds the DuckLake demo into `folder` and replaces what was there (#547): the shop of the DuckDB demo in memory, then
 * the lake from it in steps, each a snapshot. DuckLake keeps the absolute path of its data files in the catalog, so the
 * lake is built where it stays; one built next to it and moved would not find its files. Nothing may hold the old lake
 * open, and a failed build leaves no lake.
 */
export async function buildLakeDemo(folder: string, extensionDirectory?: string): Promise<string> {
  // A session that closed just now may hold a file a moment longer on Windows.
  await rm(folder, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  await mkdir(folder, { recursive: true });
  const catalog = lakeDemoCatalog(folder);
  const engine = await loadEngine(NO_ENGINE_ADVICE);
  const options = instanceOptions({ extensionDirectory });
  try {
    const instance = await engine.DuckDBInstance.create(':memory:', options);
    try {
      const connection = await instance.connect();
      try {
        for (const sql of ['INSTALL ducklake', 'LOAD ducklake', ...STOP_EXTENSIONS])
          await connection.run(sql);
        await connection.run(script);
        await connection.run(`ATTACH ${quoteLiteral(`ducklake:${catalog}`)} AS lake`);
        const gold = await goldDefinitions(connection);
        await connection.run(lakeScript.replace('GOLD_VIEWS', () => gold));
        await connection.run('USE memory');
        await connection.run('DETACH lake');
      } finally {
        connection.closeSync();
      }
    } finally {
      instance.closeSync();
    }
  } catch (error) {
    await rm(folder, { recursive: true, force: true }).catch(() => undefined);
    throw error;
  } finally {
    removeTemporaryFiles(options);
  }
  return catalog;
}

/**
 * The macros, the views and the comments of the schema gold of the shop in memory, as statements for the lake: DuckDB
 * keeps the SQL of a view, and of a macro its parameters and its body. The macros come first, because a view binds
 * when it is created; the scalar macros before the table macros, which use them. DuckLake keeps no comment on a macro.
 */
async function goldDefinitions(connection: Duckdb.DuckDBConnection): Promise<string> {
  const rows = async (sql: string): Promise<unknown[][]> => (await connection.runAndReadAll(sql)).getRowsJS();
  const gold = "database_name = 'memory' AND schema_name = 'gold'";
  const macros = await rows(
    `SELECT function_name, function_type, parameters, macro_definition FROM duckdb_functions() WHERE ${gold} AND function_type IN ('macro', 'table_macro') ORDER BY function_type, function_name`,
  );
  const views = await rows(`SELECT sql FROM duckdb_views() WHERE ${gold} ORDER BY view_name`);
  const comments = await rows(
    `SELECT 'TABLE', table_name, comment FROM duckdb_tables() WHERE ${gold} AND comment IS NOT NULL
     UNION ALL SELECT 'VIEW', view_name, comment FROM duckdb_views() WHERE ${gold} AND comment IS NOT NULL
     ORDER BY ALL`,
  );
  return [
    ...macros.map(([name, type, parameters, body]) => {
      const list = (parameters as string[]).map(quoteIdentifier).join(', ');
      return `CREATE MACRO gold.${quoteIdentifier(String(name))}(${list}) AS ${type === 'table_macro' ? 'TABLE ' : ''}${String(body)}`;
    }),
    ...views.map(([sql]) => String(sql).trim().replace(/;$/, '')),
    ...comments.map(
      ([object, name, comment]) =>
        `COMMENT ON ${String(object)} gold.${quoteIdentifier(String(name))} IS ${quoteLiteral(String(comment))}`,
    ),
  ]
    .map((statement) => `${statement};`)
    .join('\n');
}
