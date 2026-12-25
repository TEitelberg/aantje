// function_help: the functions and macros that DuckDB and the extensions of a connection's session have, read from
// `duckdb_functions()` in the MCP session of that connection, so that an assistant calls them as they are declared. Free
// of the VS Code API.
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import * as z from 'zod';
import { quoteLiteral } from '../catalog/ddl';
import { groupFunctions } from '../sql/vocabulary';
import type { FunctionInfo } from '../sql/vocabulary';
import { answer, CONNECTION } from './answer';
import type { AnswerEnv } from './answer';
import { moduleNamed, openCatalog, ToolError } from './catalog';
import type { CatalogSource } from './catalog';
import { readOwnRows } from './execute';
import type { ExecuteEnv, SessionTarget } from './execute';

/** The most functions of an answer. */
export const MAX_FUNCTIONS = 20;
/** The most overloads of a function in an answer. */
const MAX_OVERLOADS = 30;
/** The most rows of `duckdb_functions()` that one call reads. */
const MAX_FUNCTION_ROWS = 5000;
/** The most names offered when none matches, and how alike they must be. */
const MAX_SIMILAR = 8;
const MIN_SIMILARITY = 0.75;

const KINDS = ['scalar', 'aggregate', 'window', 'table', 'macro'] as const;
type Kind = (typeof KINDS)[number];

/** The values of `function_type` of a kind: a table macro is a table function to the caller. */
const TYPES: Record<Kind, readonly string[]> = {
  scalar: ['scalar'],
  aggregate: ['aggregate'],
  window: ['window'],
  table: ['table', 'table_macro'],
  macro: ['macro'],
};

const FUNCTIONS = z.object({
  connection: z.string(),
  functions: z.array(
    z.object({
      name: z.string(),
      kind: z.enum(KINDS),
      description: z.string().optional(),
      examples: z.array(z.string()),
      overloads: z.array(
        z.object({
          parameters: z.array(
            z.object({
              name: z.string(),
              type: z.string(),
              named: z
                .boolean()
                .optional()
                .describe('Passed by name after the positional ones: name => value.'),
            }),
          ),
          returns: z.string().optional(),
          varargs: z.string().optional().describe('The type of further arguments of a variadic function.'),
        }),
      ),
      overloadsCut: z.boolean().optional(),
    }),
  ),
  more: z.boolean().optional().describe(`More than ${MAX_FUNCTIONS} functions match; narrow the pattern.`),
  similar: z.array(z.string()).optional().describe('Names that look alike, when none matches.'),
});

/** Where the statement runs: a lake connected in the explorer, or a connection of a module. */
async function targetOf(env: CatalogSource, name: string): Promise<SessionTarget> {
  const own = moduleNamed(env, name);
  return own ? { profile: own } : openCatalog(env, name);
}

/** The condition on the name: equal ignoring case, or `LIKE` when the text holds `%` (an `_` stays an underscore). */
export function nameCondition(name: string): string {
  if (!name.includes('%')) return `lower(function_name) = lower(${quoteLiteral(name)})`;
  const escaped = name.replaceAll('\\', '\\\\').replaceAll('_', '\\_');
  return `lower(function_name) LIKE lower(${quoteLiteral(escaped)}) ESCAPE '\\'`;
}

/** DuckDB's own functions and those of the extensions; the macros of a lake are objects of list_objects. */
function where(name: string, kind: Kind | undefined): string {
  const types = (kind ? TYPES[kind] : ['pragma']).map((type) => quoteLiteral(type)).join(', ');
  return `database_name = 'system' AND function_type ${kind ? 'IN' : 'NOT IN'} (${types}) AND ${nameCondition(name)}`;
}

const list = (value: unknown): unknown[] => {
  if (typeof value !== 'string') return [];
  const parsed: unknown = JSON.parse(value);
  return Array.isArray(parsed) ? parsed : [];
};

function shaped(info: FunctionInfo) {
  return {
    name: info.name,
    kind: info.kind,
    ...(info.description !== undefined && info.description !== '' && { description: info.description }),
    examples: [...info.examples],
    overloads: info.overloads.slice(0, MAX_OVERLOADS).map((overload) => ({
      parameters: overload.parameters.map(({ name, type, named }) => ({
        name,
        type,
        ...(named === true && { named }),
      })),
      ...(overload.returns !== undefined && { returns: overload.returns }),
      ...(overload.varargs !== undefined && { varargs: overload.varargs }),
    })),
    ...(info.overloads.length > MAX_OVERLOADS && { overloadsCut: true }),
  };
}

export async function functionHelp(
  env: ExecuteEnv & CatalogSource,
  args: { readonly connection: string; readonly name: string; readonly kind?: Kind },
  signal: AbortSignal,
): Promise<z.infer<typeof FUNCTIONS>> {
  const name = args.name.trim();
  if (name === '' || name.length > 200) throw new ToolError('Give a function name or a pattern with %.');
  const target = await targetOf(env, args.connection);
  const condition = where(name, args.kind);
  const read = async (sql: string, maxRows: number) =>
    (await readOwnRows(env, target, sql, maxRows, signal)).rows;
  const rows = await read(
    `WITH names AS (
       SELECT DISTINCT function_name FROM duckdb_functions() WHERE ${condition} ORDER BY function_name LIMIT ${MAX_FUNCTIONS + 1}
     )
     SELECT function_name, function_type, description, to_json(examples)::VARCHAR, return_type,
            to_json(parameters)::VARCHAR, to_json(parameter_types)::VARCHAR, varargs
     FROM duckdb_functions()
     WHERE ${condition} AND function_name IN (SELECT function_name FROM names)
     ORDER BY function_name, function_type, len(parameters)`,
    MAX_FUNCTION_ROWS,
  );
  const grouped = [
    ...groupFunctions(
      rows.map(([fn, type, description, examples, returns, parameters, types, varargs]) => [
        fn,
        type,
        description,
        list(examples),
        returns,
        list(parameters),
        list(types),
        varargs,
      ]),
    ).values(),
  ];
  const connection = target.profile.name;
  if (grouped.length > 0) {
    return {
      connection,
      functions: grouped.slice(0, MAX_FUNCTIONS).map(shaped),
      ...(grouped.length > MAX_FUNCTIONS && { more: true }),
    };
  }
  if (name.includes('%')) return { connection, functions: [] };
  const similar = await read(
    `SELECT function_name, max(jaro_winkler_similarity(lower(function_name), lower(${quoteLiteral(name)}))) AS alike
     FROM duckdb_functions() WHERE ${where('%', args.kind)}
     GROUP BY function_name HAVING alike >= ${MIN_SIMILARITY} ORDER BY alike DESC, function_name LIMIT ${MAX_SIMILAR}`,
    MAX_SIMILAR,
  );
  return { connection, functions: [], similar: similar.map(([fn]) => String(fn)) };
}

export function registerFunctionHelp(server: McpServer, env: ExecuteEnv & CatalogSource & AnswerEnv): void {
  server.registerTool(
    'function_help',
    {
      title: 'Help on functions',
      description: `The functions and macros of DuckDB and of the extensions that the session of a connection loads (DuckLake and those of aantje's modules among them), from duckdb_functions(): kind, overloads with parameters, types and the named parameters of table functions, return type, description and examples. Pass a name, or a pattern with % (ducklake_%), and optionally the kind; at most ${MAX_FUNCTIONS} functions. Without a match it offers names that look alike. Call it before using a function whose signature is not certain. The macros of the lake are objects of list_objects and describe_object.`,
      inputSchema: z.object({
        connection: CONNECTION,
        name: z.string().describe('The function name, or a pattern with % such as list_%.'),
        kind: z.enum(KINDS).optional(),
      }),
      outputSchema: FUNCTIONS,
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    (args, { signal }) =>
      answer(env, { tool: 'function_help', connection: args.connection, args }, () =>
        functionHelp(env, args, signal),
      ),
  );
}
