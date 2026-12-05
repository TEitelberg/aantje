// Save Result as Table and Append to Table of the results panel: the statement of a result that only reads, written
// into a new SQL document of its connection as `CREATE TABLE ... AS` or `INSERT INTO`; nothing runs. The schemas and
// tables that the pickers offer are those of the catalog that the session of the new document starts in, the lake (a
// session without a lake: its current catalog), read in the session of the editor while no transaction is open there.
// The statement names the objects of its own connection, so the table goes into that connection.
import { foldIdentifier, qualifiedName } from '../catalog/ddl';
import { LAKE } from '../data/attach';
import type { GridValue } from '../data/types';

/** `create`: Save Result as Table, a new table of the rows; `append`: Append to Table, the rows into a table. */
export type ResultTableMode = 'create' | 'append';

/** A schema of the current catalog of the session, and whether it is the current schema. */
export interface SessionSchema {
  readonly name: string;
  readonly current: boolean;
}

/** A table or view of the current catalog of the session. */
export interface SessionRelation {
  readonly schema: string;
  readonly name: string;
  readonly kind: 'table' | 'view';
}

// The catalog that a new session of the connection starts in: the lake, or the current catalog of a session without
// one. A `USE` of another catalog in the editor does not reach the new document, so its catalog is not offered.
const CATALOG = `(SELECT coalesce(max(database_name) FILTER (WHERE database_name = '${LAKE}'), current_database()) FROM duckdb_databases())`;

/** The schemas of that catalog by name, the current schema of the session marked when the session is in it. */
export const SCHEMAS_QUERY = `SELECT schema_name, database_name = current_database() AND schema_name = current_schema() FROM duckdb_schemas() WHERE database_name = ${CATALOG} ORDER BY schema_name`;

/** The tables and views of that catalog, by schema and name. */
export const RELATIONS_QUERY =
  `SELECT schema_name, table_name, 'table' FROM duckdb_tables() WHERE database_name = ${CATALOG} ` +
  `UNION ALL SELECT schema_name, view_name, 'view' FROM duckdb_views() WHERE database_name = ${CATALOG} AND NOT internal ` +
  'ORDER BY 1, 2';

type Rows = readonly (readonly GridValue[])[];

export const schemasOf = (rows: Rows): SessionSchema[] =>
  rows.map(([name, current]) => ({ name: String(name), current: current === true }));

export const relationsOf = (rows: Rows): SessionRelation[] =>
  rows.map(([schema, name, kind]) => ({
    schema: String(schema),
    name: String(name),
    kind: kind === 'view' ? 'view' : 'table',
  }));

/**
 * The script of the document: `CREATE TABLE <schema>.<name> AS` or `INSERT INTO <schema>.<name>`, then the statement as
 * it ran. A line comment at its end would swallow the semicolon, which then goes on a line of its own.
 */
export function resultTableScript(
  mode: ResultTableMode,
  schema: string,
  name: string,
  statement: string,
): string {
  const target = qualifiedName(schema, name);
  const head = mode === 'create' ? `CREATE TABLE ${target} AS` : `INSERT INTO ${target}`;
  const body = statement.trim();
  const lastLine = body.slice(body.lastIndexOf('\n') + 1);
  return `${head}\n${body}${lastLine.includes('--') ? '\n' : ''};\n`;
}

/** Why the name cannot be that of a new table in the schema: empty, or taken by a table or view, as DuckDB compares names. */
export function nameProblem(
  name: string,
  schema: string,
  relations: readonly SessionRelation[],
): string | undefined {
  if (name.trim() === '') return 'Enter the name of the new table.';
  const taken = relations.find(
    (relation) =>
      foldIdentifier(relation.schema) === foldIdentifier(schema) &&
      foldIdentifier(relation.name) === foldIdentifier(name),
  );
  return taken
    ? `There is a ${taken.kind} ${qualifiedName(taken.schema, taken.name)}: choose another name, or Append to Table... for a table.`
    : undefined;
}
