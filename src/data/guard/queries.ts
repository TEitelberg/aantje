import { foldIdentifier, quoteLiteral } from '../../catalog/ddl';
import { LEADING_BLANKS, NETWORK_HOST } from '../../catalog/locations';
import { visible } from '../../catalog/queries/shared';
import { LAKE } from '../attach';
import type { TableRef } from '../types';

// The statements of the guard; none of them runs the SQL that a catalog stores.

export type Rows = (sql: string) => Promise<readonly (readonly unknown[])[]>;

// The catalog database the DuckLake extension attaches next to a lake; it holds `ducklake_view` and `ducklake_macro`.
const metadataOf = (alias: string): string => `__ducklake_metadata_${alias}`;
export const METADATA = metadataOf(LAKE);

// DuckDB folds the case of ASCII letters only when it looks a name up (`T` finds `t`, `É` does not find `é`): in SQL as
// `foldIdentifier` does it in text; `lower()` would also fold other letters and report names as equal that DuckDB tells
// apart.
const UPPER = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ';
export const foldSql = (expression: string): string =>
  `translate(${expression}, '${UPPER}', '${UPPER.toLowerCase()}')`;

// Every function of the DuckLake extension, `ducklake_<name>`. The lake catalog offers some of them as `lake.<name>()`
// (DuckDB 2.0.0 lists only the macros of the lake under its database name, not these), so each `<name>` may be a
// maintenance call when it is not read-only. The set is a superset of what the lake offers: refusing more is safe.
export function lakeFunctionsQuery(): string {
  return `SELECT DISTINCT function_name FROM duckdb_functions() WHERE starts_with(function_name, 'ducklake_')`;
}

// The versions of the engine and of the DuckLake extension: the functions the engine lists depend on nothing else.
export function engineVersionQuery(): string {
  return `SELECT v.library_version, e.extension_version FROM pragma_version() v LEFT JOIN duckdb_extensions() e ON e.extension_name = 'ducklake'`;
}

export const inNames = (expression: string, names: ReadonlySet<string>): string =>
  `${foldSql(expression)} IN (${[...names].map(quoteLiteral).join(', ')})`;

// The tables and views that DuckDB resolves a request to: it folds the case of ASCII letters in schema and name, so
// these are all the relations of that name. More than one is a lake DuckDB itself cannot create; only a hand-written
// catalog has it.
export function relationsQuery(table: TableRef, snapshot: string, alias: string = LAKE): string {
  const metadata = metadataOf(alias);
  const found = (kind: string, relation: string, column: string): string =>
    `SELECT '${kind}' FROM ${metadata}.${relation} r JOIN ${metadata}.ducklake_schema s ON s.schema_id = r.schema_id WHERE ${foldSql('s.schema_name')} = ${quoteLiteral(foldIdentifier(table.schema))} AND ${foldSql(`r.${column}`)} = ${quoteLiteral(foldIdentifier(table.table))} AND ${visible('r', snapshot)} AND ${visible('s', snapshot)}`;
  return `${found('view', 'ducklake_view', 'view_name')} UNION ALL ${found('table', 'ducklake_table', 'table_name')}`;
}

/**
 * The tables and views of a DuckDB database without DuckLake (#512) that DuckDB resolves a request to, as the lake's
 * `relationsQuery` does: more than one differ only in the case of their names.
 */
export function plainRelationsQuery(table: TableRef, catalog: string): string {
  const found = (kind: string, from: string, column: string): string =>
    `SELECT '${kind}' FROM ${from}() WHERE database_name = ${quoteLiteral(catalog)} AND NOT internal AND ${foldSql('schema_name')} = ${quoteLiteral(foldIdentifier(table.schema))} AND ${foldSql(column)} = ${quoteLiteral(foldIdentifier(table.table))}`;
  return `${found('view', 'duckdb_views', 'view_name')} UNION ALL ${found('table', 'duckdb_tables', 'table_name')}`;
}

// The snapshot that DuckLake reads the lake at in the transaction that runs it, as an SQL expression: the first read of the
// lake of a transaction fixes it, and the statement of that transaction binds its views at it (a lake attached at an
// older snapshot, at that one). The reads of a statement of the MCP tools and of a relation of the preview are judged at
// it, so that the check and the statement see the same views, also on a PostgreSQL catalog or a SQLite one in WAL mode,
// where a read of the catalog tables in the same transaction sees what another process committed since (the newest
// `snapshot_id` there is not the snapshot of the transaction).
export function transactionSnapshot(alias: string = LAKE): string {
  return `(SELECT id FROM ducklake_current_snapshot('${alias}'))`;
}

// The last reads of the guard, of the preview and of the MCP tools alike: how many snapshots up to `snapshot`, the
// snapshot of the transaction, DuckLake holds in its own transaction (`ducklake_snapshots` answers from the catalog that
// it loaded at the first read of the transaction), against how many the catalog tables hold and whether they hold
// `snapshot` itself, in the transaction that began at the first read of the guard, which can be later. An expiry between
// the two deletes the rows of a snapshot, the current one's as well as a version that `AT` asks for, and the reads of the
// guard then missed them: the counts differ. On a Quack server `ducklake_snapshots` lists what the catalog holds now, up
// to the snapshot of the transaction, so there the counts agree after an expiry, and only `snapshot` itself, gone from the
// catalog tables, tells it. Two statements: a Quack server cannot run two scans in one.
function lakeSnapshotsQuery(snapshot: string, alias: string = LAKE): string {
  return `SELECT count(*) FROM ducklake_snapshots('${alias}') WHERE snapshot_id <= ${String(Number(snapshot))}`;
}

function catalogSnapshotsQuery(snapshot: string, alias: string = LAKE): string {
  const n = String(Number(snapshot));
  return `SELECT count(*), count(*) FILTER (WHERE snapshot_id = ${n}) FROM ${metadataOf(alias)}.ducklake_snapshot WHERE snapshot_id <= ${n}`;
}

/**
 * Whether the catalog tables still hold what DuckLake holds up to `snapshot`, the snapshot of the transaction, and that
 * snapshot itself. When they do not, an expiry deleted rows between the reads of the guard, and what it read does not
 * say what the engine binds: nothing it concluded from them may be trusted.
 */
export async function catalogKeepsSnapshot(
  rows: Rows,
  snapshot: string,
  alias: string = LAKE,
): Promise<boolean> {
  const held = (await rows(lakeSnapshotsQuery(snapshot, alias)))[0]?.[0];
  const [upTo, current] = (await rows(catalogSnapshotsQuery(snapshot, alias)))[0] ?? [];
  return Number(upTo) === Number(held) && Number(current) === 1;
}

// The rows of the catalog whose folded `column` is one of `names` and that exist at the snapshot, or whose is one of
// `every`, whatever the snapshot: a statement that reads a view `AT (VERSION => n)` binds the view as it was then.
function matching(
  alias: string,
  column: string,
  snapshot: string,
  names: ReadonlySet<string>,
  every: ReadonlySet<string>,
): string {
  const current =
    names.size === 0
      ? 'false'
      : `${inNames(`${alias}.${column}`, names)} AND ${visible(alias, snapshot)} AND ${visible('s', snapshot)}`;
  return every.size === 0 ? current : `(${current}) OR ${inNames(`${alias}.${column}`, every)}`;
}

// The views of the lake at the snapshot whose folded name is one of `names`, and every version of those named in `every`
// (every schema; which one DuckDB resolves a reference to depends on the view that holds it, so all of them are followed,
// which can only refuse more).
export function viewsQuery(
  snapshot: string,
  names: ReadonlySet<string>,
  every: ReadonlySet<string> = new Set(),
): string {
  return `SELECT 'view', s.schema_name, v.view_name, json_serialize_sql(v.sql) FROM ${METADATA}.ducklake_view v JOIN ${METADATA}.ducklake_schema s ON s.schema_id = v.schema_id WHERE ${matching('v', 'view_name', snapshot, names, every)}`;
}

// A scalar macro stores an expression, a table macro a query.
export function macrosQuery(
  snapshot: string,
  names: ReadonlySet<string>,
  every: ReadonlySet<string> = new Set(),
): string {
  return `SELECT 'macro', s.schema_name, m.macro_name, json_serialize_sql(CASE WHEN i.type = 'scalar' THEN 'SELECT ' || i.sql ELSE i.sql END) FROM ${METADATA}.ducklake_macro m JOIN ${METADATA}.ducklake_macro_impl i ON i.macro_id = m.macro_id JOIN ${METADATA}.ducklake_schema s ON s.schema_id = m.schema_id WHERE ${matching('m', 'macro_name', snapshot, names, every)}`;
}

// The tables of the lake visible at the snapshot whose folded name is one of `names`, as schema and table.
export function tablesQuery(snapshot: string, names: ReadonlySet<string>): string {
  return `SELECT s.schema_name, t.table_name FROM ${METADATA}.ducklake_table t JOIN ${METADATA}.ducklake_schema s ON s.schema_id = t.schema_id WHERE ${inNames('t.table_name', names)} AND ${visible('t', snapshot)} AND ${visible('s', snapshot)}`;
}

// A scheme (`x://`) or a network path (`//host`, `\\host`) at the start; used in SQL to list only the files that could
// leave this machine. `translate` lower-cases the ASCII letters of a scheme without folding the rest.
const hasOrigin = String.raw`^${LEADING_BLANKS}(?:[a-z][a-z0-9+.-]*://|${NETWORK_HOST})`;

// The resolved paths of the table's data and delete files visible at the snapshot that could leave this machine.
export function snapshotFilesQuery(
  table: TableRef,
  snapshot: number | undefined,
  alias: string = LAKE,
): string {
  const list = `ducklake_list_files('${alias}', ${quoteLiteral(table.table)}, schema => ${quoteLiteral(table.schema)}${snapshot === undefined ? '' : `, snapshot_version => ${snapshot}`})`;
  return `SELECT DISTINCT f FROM (SELECT data_file AS f FROM ${list} UNION ALL SELECT delete_file FROM ${list}) WHERE f IS NOT NULL AND regexp_matches(${foldSql('replace(f, chr(92), chr(47))')}, ${quoteLiteral(hasOrigin)})`;
}

// Every data and delete file whose lifetime overlaps `[from, to]`, with the stored paths that locate it. `table_changes`
// reads the data and delete files of older snapshots, which the newest snapshot no longer lists, so Show Changes cannot
// rely on a single-snapshot listing. `at` is the snapshot the engine binds the table name at (`to` for Show Changes,
// where a table renamed or dropped later still resolves); its and its schema's newest stored paths locate the files, as
// the catalog reader does.
export function rangeFilesQuery(
  table: TableRef,
  at: string,
  range: { readonly from: number; readonly to: number },
): string {
  const latestTable = `t.begin_snapshot = (SELECT max(v.begin_snapshot) FROM ${METADATA}.ducklake_table v WHERE v.table_id = t.table_id)`;
  const latestSchema = `sc.begin_snapshot = (SELECT max(w.begin_snapshot) FROM ${METADATA}.ducklake_schema w WHERE w.schema_id = sc.schema_id)`;
  return `WITH ids AS (
      SELECT r.table_id FROM ${METADATA}.ducklake_table r JOIN ${METADATA}.ducklake_schema s ON s.schema_id = r.schema_id
      WHERE ${foldSql('s.schema_name')} = ${quoteLiteral(foldIdentifier(table.schema))} AND ${foldSql('r.table_name')} = ${quoteLiteral(foldIdentifier(table.table))} AND ${visible('r', at)} AND ${visible('s', at)}),
    tbl AS (
      SELECT t.table_id, t.path AS table_path, t.path_is_relative AS table_relative,
        sc.path AS schema_path, sc.path_is_relative AS schema_relative
      FROM ${METADATA}.ducklake_table t JOIN ${METADATA}.ducklake_schema sc ON sc.schema_id = t.schema_id
      WHERE t.table_id IN (SELECT table_id FROM ids) AND ${latestTable} AND ${latestSchema})
    SELECT x.path, x.path_is_relative, tbl.table_path, tbl.table_relative, tbl.schema_path, tbl.schema_relative
    FROM (
      SELECT path, path_is_relative, table_id, begin_snapshot, end_snapshot FROM ${METADATA}.ducklake_data_file
      UNION ALL SELECT path, path_is_relative, table_id, begin_snapshot, end_snapshot FROM ${METADATA}.ducklake_delete_file
    ) x JOIN tbl ON tbl.table_id = x.table_id
    WHERE x.begin_snapshot <= ${String(range.to)} AND (x.end_snapshot IS NULL OR x.end_snapshot > ${String(range.from)})`;
}
