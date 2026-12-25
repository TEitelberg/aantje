import type { AttachedReader, AttachedSchema } from '../catalog/model';
import { byName, collator } from '../order';
import type { Query } from './catalog';

// The databases that are attached to the shared DuckDB of a connection besides its own (#552): a SQL document, Copy to
// Connection and Data Compare attach a lake or another file there. Only DuckDB's own catalog functions are read; no view
// is bound.

export function attachedReader(query: Query, own: string): AttachedReader {
  return {
    async databases() {
      const rows = await query(
        `SELECT database_name, type, path, readonly FROM duckdb_databases()
         WHERE NOT internal AND database_name <> ? ORDER BY database_name`,
        [own],
      );
      return rows.map((row) => ({
        name: String(row.database_name),
        type: String(row.type),
        // The path of another type is a connection string, which can hold a password.
        path: row.type === 'duckdb' && typeof row.path === 'string' ? row.path : null,
        readOnly: row.readonly === true,
      }));
    },
    async schemas(database) {
      const [schemas, tables, views] = await Promise.all([
        // DuckDB marks the schema main of a database as internal; every schema of it is shown.
        query('SELECT schema_name FROM duckdb_schemas() WHERE database_name = ?', [database]),
        query(
          'SELECT schema_name, table_name FROM duckdb_tables() WHERE database_name = ? AND NOT temporary',
          [database],
        ),
        query(
          'SELECT schema_name, view_name FROM duckdb_views() WHERE database_name = ? AND NOT internal AND NOT temporary',
          [database],
        ),
      ]);
      const of = (rows: typeof tables, schema: string, column: string): string[] =>
        rows
          .filter((row) => String(row.schema_name) === schema)
          .map((row) => String(row[column]))
          .toSorted(collator.compare);
      return schemas
        .map((row): AttachedSchema => {
          const name = String(row.schema_name);
          return { name, tables: of(tables, name, 'table_name'), views: of(views, name, 'view_name') };
        })
        .toSorted(byName);
    },
    async columns(database, schema, relation) {
      const rows = await query(
        `SELECT column_name, data_type, is_nullable FROM duckdb_columns()
         WHERE database_name = ? AND schema_name = ? AND table_name = ? ORDER BY column_index`,
        [database, schema, relation],
      );
      return rows.map((row) => ({
        name: String(row.column_name),
        type: String(row.data_type),
        nullable: row.is_nullable !== false,
      }));
    },
  };
}
