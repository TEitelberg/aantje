import { foldIdentifier, quoteLiteral } from '../../catalog/ddl';
import { viewParts } from '../../plain/view-sql';
import type { ViewToken } from '../../plain/view-sql';
import { inNames } from './queries';
import type { Rows } from './queries';
import type { Definition, DefinitionSource } from './view-closure';

// The views and macros of a DuckDB database without DuckLake (#512), for the closure of the view guard: DuckDB keeps
// them in its own catalog (`duckdb_views()`, `duckdb_functions()`), a view as its whole `CREATE VIEW` statement, whose
// query DuckDB's tokens split off (`plain/view-sql.ts`) before `json_serialize_sql` parses it, as it parses the query that
// a DuckLake stores. The database has no snapshots: every name is read as it is now.

/** The definitions of the database `catalog`, as its name is given to DuckDB. */
export function plainDefinitions(catalog: string): DefinitionSource {
  const database = `database_name = ${quoteLiteral(catalog)} AND NOT internal`;
  return {
    own: foldIdentifier(catalog),
    called: 'the database',
    async definitions(rows, _at, kinds, names, every = new Set()) {
      const wanted = new Set([...names, ...every]);
      if (wanted.size === 0) return [];
      const found: Definition[] = [];
      if (kinds.includes('view')) {
        const views = await rows(
          `SELECT schema_name, view_name, sql FROM duckdb_views() WHERE ${database} AND ${inNames('view_name', wanted)}`,
        );
        for (const [schema, name, sql] of views) {
          found.push({
            kind: 'view',
            schema: String(schema),
            name: String(name),
            ast: typeof sql === 'string' ? await queryTree(rows, sql) : null,
          });
        }
      }
      if (kinds.includes('macro')) {
        // A scalar macro keeps an expression, a table macro a query.
        const macros = await rows(
          `SELECT schema_name, function_name, json_serialize_sql(CASE WHEN function_type = 'macro' THEN 'SELECT ' || macro_definition ELSE macro_definition END) FROM duckdb_functions() WHERE ${database} AND function_type IN ('macro', 'table_macro') AND ${inNames('function_name', wanted)}`,
        );
        for (const [schema, name, ast] of macros) {
          found.push({
            kind: 'macro',
            schema: String(schema),
            name: String(name),
            ast: typeof ast === 'string' ? ast : null,
          });
        }
      }
      return found;
    },
  };
}

// The parse tree of the query of a stored `CREATE VIEW` statement; null when the tokens show no query, which the closure
// then refuses as SQL it cannot check.
async function queryTree(rows: Rows, sql: string): Promise<string | null> {
  const tokens = (await rows(`SELECT start, token_type, word FROM sql_tokenize(${quoteLiteral(sql)})`)).map(
    ([start, type, word]): ViewToken => ({ start: Number(start), type: String(type), word: String(word) }),
  );
  const parts = viewParts(sql, tokens);
  if (!parts) return null;
  const tree = (await rows(`SELECT json_serialize_sql(${quoteLiteral(parts.query)})`))[0]?.[0];
  return typeof tree === 'string' ? tree : null;
}
