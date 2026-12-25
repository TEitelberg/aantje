import { qualifiedName } from '../catalog/ddl';
import type { Row } from '../catalog/drivers/driver';
import type {
  ColumnInfo,
  EngineTableDdl,
  MacroInfo,
  TableConstraint,
  TableKeys,
  ViewInfo,
} from '../catalog/model';
import type { PlainDatabase } from './database';
import type { StableIds } from './ids';
import { columnShape } from './types';
import type { ColumnShape } from './types';
import { viewParts } from './view-sql';
import type { ViewToken } from './view-sql';

// What the reader of a DuckDB database without DuckLake reads (#512): DuckDB's own catalog functions of the database,
// never the SQL of an object parsed by aantje. Every read is of the database as it is now.

export type Query = (sql: string, params?: readonly (string | number | boolean | null)[]) => Promise<Row[]>;

/** A table or view of the database, with the ids that the tree and the compares know it by. */
export interface RelationRow {
  readonly schema: string;
  readonly name: string;
  readonly id: number;
  readonly schemaId: number;
  readonly comment: string | null;
}

export interface TableRow extends RelationRow {
  /** DuckDB's estimate of the rows (`estimated_size`). */
  readonly rows: number;
}

export interface ViewRow extends RelationRow {
  /** The whole `CREATE VIEW` statement, as DuckDB keeps it. */
  readonly sql: string;
}

export class PlainCatalog {
  readonly catalog: string;

  constructor(
    private readonly query: Query,
    private readonly database: PlainDatabase,
    private readonly ids: StableIds,
  ) {
    this.catalog = database.catalog;
  }

  schemaId(schema: string): number {
    return this.ids.of('schema', schema);
  }

  // Tables and views share the names of a schema in DuckDB, so they share the ids too.
  relationId(schema: string, name: string): number {
    return this.ids.of('relation', schema, name);
  }

  private columnId(schema: string, table: string, path: readonly string[]): number {
    return this.ids.of('column', schema, table, ...path);
  }

  async tables(): Promise<TableRow[]> {
    const rows = await this.query(
      `SELECT schema_name, table_name, estimated_size, comment FROM duckdb_tables()
       WHERE database_name = ? AND NOT temporary ORDER BY schema_name, table_name`,
      [this.catalog],
    );
    return rows.map((row) => ({
      ...this.relation(String(row.schema_name), String(row.table_name), row.comment),
      rows: Number(row.estimated_size ?? 0),
    }));
  }

  async views(): Promise<ViewRow[]> {
    const rows = await this.query(
      `SELECT schema_name, view_name, sql, comment FROM duckdb_views()
       WHERE database_name = ? AND NOT internal AND NOT temporary ORDER BY schema_name, view_name`,
      [this.catalog],
    );
    return rows.map((row) => ({
      ...this.relation(String(row.schema_name), String(row.view_name), row.comment),
      sql: String(row.sql),
    }));
  }

  private relation(schema: string, name: string, comment: unknown): RelationRow {
    return {
      schema,
      name,
      id: this.relationId(schema, name),
      schemaId: this.schemaId(schema),
      comment: textOrNull(comment),
    };
  }

  /** The view with its query and column aliases, split from the stored statement by DuckDB's tokens. */
  async view(row: ViewRow): Promise<ViewInfo> {
    const tokens = (await this.query('SELECT start, token_type, word FROM sql_tokenize(?)', [row.sql])).map(
      (token): ViewToken => ({
        start: Number(token.start),
        type: String(token.token_type),
        word: String(token.word),
      }),
    );
    // A statement the tokens do not split keeps its whole text: the view DDL then shows it as DuckDB stored it.
    const parts = viewParts(row.sql, tokens) ?? { columnAliases: [], query: row.sql };
    return {
      id: row.id,
      schemaId: row.schemaId,
      name: row.name,
      comment: row.comment,
      sql: parts.query,
      dialect: 'duckdb',
      columnAliases: parts.columnAliases,
    };
  }

  /**
   * The columns of tables with their nested fields. The nesting is the engine's: the column types of a prepared
   * `SELECT * ... LIMIT 0`, which binds the table and runs nothing. Nullability, defaults and comments come from
   * `duckdb_columns()`.
   */
  async tableColumns(tables: readonly RelationRow[]): Promise<Map<number, ColumnInfo[]>> {
    const result = new Map<number, ColumnInfo[]>();
    if (tables.length === 0) return result;
    const facts = await this.query(
      `SELECT schema_name, table_name, column_name, is_nullable, column_default, comment FROM duckdb_columns()
       WHERE database_name = ? ORDER BY schema_name, table_name, column_index`,
      [this.catalog],
    );
    const factOf = new Map(
      facts.map((row) => [
        [row.schema_name, row.table_name, row.column_name].map(String).join('\u0000'),
        row,
      ]),
    );
    const connection = await this.database.connect();
    try {
      for (const table of tables) {
        const prepared = await connection.prepare(
          `SELECT * FROM ${qualifiedName(this.catalog, table.schema, table.name)} LIMIT 0`,
        );
        try {
          const columns: ColumnInfo[] = [];
          for (let index = 0; index < prepared.columnCount; index++) {
            const name = prepared.columnName(index);
            const fact = factOf.get([table.schema, table.name, name].join('\u0000'));
            columns.push(
              this.column(table, [name], columnShape(this.database.engine, prepared.columnType(index)), {
                nullable: fact?.is_nullable !== false,
                defaultValue: textOrNull(fact?.column_default),
                comment: textOrNull(fact?.comment),
              }),
            );
          }
          result.set(table.id, columns);
        } finally {
          prepared.destroySync();
        }
      }
    } finally {
      connection.closeSync();
    }
    return result;
  }

  private column(
    table: RelationRow,
    path: readonly string[],
    shape: ColumnShape,
    facts: Pick<ColumnInfo, 'nullable' | 'defaultValue' | 'comment'>,
  ): ColumnInfo {
    return {
      id: this.columnId(table.schema, table.name, path),
      name: path.at(-1) ?? '',
      type: shape.type,
      ...facts,
      children: shape.children.map((child) =>
        this.column(table, [...path, child.name], child.shape, {
          nullable: true,
          defaultValue: null,
          comment: null,
        }),
      ),
    };
  }

  /** The view's columns as DuckDB stored them when the view was created: names and types, nothing is bound. */
  async viewColumns(row: RelationRow): Promise<ColumnInfo[]> {
    const rows = await this.query(
      `SELECT column_name, data_type, comment FROM duckdb_columns()
       WHERE database_name = ? AND schema_name = ? AND table_name = ? ORDER BY column_index`,
      [this.catalog, row.schema, row.name],
    );
    return rows.map((fact) => ({
      id: this.columnId(row.schema, row.name, [String(fact.column_name)]),
      name: String(fact.column_name),
      type: String(fact.data_type),
      nullable: true,
      defaultValue: null,
      comment: textOrNull(fact.comment),
      children: [],
    }));
  }

  /** The engine's `CREATE TABLE` of a table, with its constraints, and the `CREATE INDEX` of its indexes. */
  async tableDdl(schema: string, name: string): Promise<EngineTableDdl | undefined> {
    const [table] = await this.query(
      'SELECT sql FROM duckdb_tables() WHERE database_name = ? AND schema_name = ? AND table_name = ?',
      [this.catalog, schema, name],
    );
    if (typeof table?.sql !== 'string') return undefined;
    const indexes = await this.query(
      `SELECT sql FROM duckdb_indexes() WHERE database_name = ? AND schema_name = ? AND table_name = ?
       ORDER BY index_name`,
      [this.catalog, schema, name],
    );
    return {
      table: table.sql,
      indexes: indexes.map((index) => textOrNull(index.sql)).filter((sql): sql is string => sql !== null),
    };
  }

  /** The keys, checks and indexes of a table, in DuckDB's order; NOT NULL is left to the columns (#553). */
  async tableKeys(schema: string, name: string): Promise<TableKeys> {
    const where = 'WHERE database_name = ? AND schema_name = ? AND table_name = ?';
    const [constraints, indexes] = await Promise.all([
      this.query(
        `SELECT constraint_name, constraint_type, to_json(constraint_column_names)::VARCHAR AS columns, constraint_text
         FROM duckdb_constraints() ${where} AND constraint_type IN ('PRIMARY KEY', 'UNIQUE', 'FOREIGN KEY', 'CHECK')
         ORDER BY constraint_index`,
        [this.catalog, schema, name],
      ),
      this.query(
        `SELECT index_name, is_unique, expressions, sql, comment FROM duckdb_indexes() ${where} ORDER BY index_name`,
        [this.catalog, schema, name],
      ),
    ]);
    return {
      constraints: constraints.map((row) => ({
        name: String(row.constraint_name),
        type: String(row.constraint_type) as TableConstraint['type'],
        columns: jsonList(row.columns).filter((column): column is string => column !== null),
        text: String(row.constraint_text),
      })),
      indexes: indexes.map((row) => ({
        name: String(row.index_name),
        unique: row.is_unique === true,
        expressions: String(row.expressions ?? ''),
        sql: textOrNull(row.sql),
        comment: textOrNull(row.comment),
      })),
    };
  }

  /** The macros of a schema (or of all schemas), the overloads of one name as the implementations of one macro. */
  async macros(wanted: number | null): Promise<MacroInfo[]> {
    const rows = await this.query(
      `SELECT schema_name, function_name, function_type, to_json(parameters)::VARCHAR AS parameters,
              to_json(parameter_types)::VARCHAR AS parameter_types, macro_definition
       FROM duckdb_functions()
       WHERE database_name = ? AND function_type IN ('macro', 'table_macro') AND NOT internal
       ORDER BY schema_name, function_name`,
      [this.catalog],
    );
    const macros = new Map<number, MacroInfo>();
    for (const row of rows) {
      const schema = String(row.schema_name);
      if (wanted !== null && this.schemaId(schema) !== wanted) continue;
      const name = String(row.function_name);
      const id = this.ids.of('macro', schema, name);
      const types = jsonList(row.parameter_types);
      const implementation = {
        dialect: 'duckdb',
        parameters: jsonList(row.parameters).map((parameter, index) => ({
          name: parameter ?? '',
          type: types[index] ?? null,
          defaultValue: null,
        })),
        sql: textOrNull(row.macro_definition) ?? '',
      };
      macros.set(id, {
        id,
        schemaId: this.schemaId(schema),
        name,
        kind: row.function_type === 'table_macro' ? 'table' : 'scalar',
        implementations: [...(macros.get(id)?.implementations ?? []), implementation],
      });
    }
    return [...macros.values()];
  }
}

// Comments, defaults and definitions are VARCHAR columns of DuckDB's catalog functions.
export function textOrNull(value: unknown): string | null {
  return typeof value === 'string' ? value : null;
}

function jsonList(value: unknown): (string | null)[] {
  if (typeof value !== 'string') return [];
  try {
    const parsed: unknown = JSON.parse(value);
    return Array.isArray(parsed) ? parsed.map((item) => (typeof item === 'string' ? item : null)) : [];
  } catch {
    return [];
  }
}
