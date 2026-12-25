import { foldIdentifier, sameIdentifier } from '../../catalog/ddl';
import { isQuackFunction } from '../../duckdb/quack';
import { FILE_FUNCTION_PREFIXES } from '../../optional/sql';
import { changesLake, READ_ONLY_FUNCTIONS } from '../../sql/ducklake';
import { writingFunction } from '../../sql/statement-kind';
import { LAKE } from '../attach';
import { engineVersionQuery, lakeFunctionsQuery, macrosQuery, METADATA, viewsQuery } from './queries';
import type { Rows } from './queries';

/**
 * The functions that run SQL or bind a relation by a text that is assembled while the statement runs (`query_table`
 * takes any constant expression), which no check of the text can see; a view and a statement of the MCP tools may not
 * call one. `pragma_table_info` and `pragma_show` bind the relation that their text names, a view over a file among them,
 * and read the file for its columns. `histogram` and `histogram_values` are macros of the engine that call `query_table`
 * with their first argument; `sql-function-state.test.ts` finds every other macro of the engine that reaches one of the
 * others.
 */
export const DYNAMIC_SQL_FUNCTIONS: ReadonlySet<string> = new Set([
  'query',
  'query_table',
  'json_execute_serialized_sql',
  'histogram',
  'histogram_values',
  'pragma_table_info',
  'pragma_show',
]);

// The two functions of the list that give the columns of a relation, which `DESCRIBE <relation>` gives too, with the name in
// the statement where the check reads it.
const DESCRIBING_FUNCTIONS: ReadonlySet<string> = new Set(['pragma_table_info', 'pragma_show']);

const CHECKPOINT_FUNCTIONS: ReadonlySet<string> = new Set(['checkpoint', 'force_checkpoint']);

// The read-only functions as the catalog offers them without the prefix (`lake.snapshots()`, `main.table_changes(...)`).
// Any other function reached through a catalog or schema name may write and is refused, unless it is a macro of the lake.
const READ_ONLY_QUALIFIED: ReadonlySet<string> = new Set(
  [...READ_ONLY_FUNCTIONS].map((name) => name.replace(/^ducklake_/, '')),
);

// The maintenance and write functions as the catalog itself offers them, without the prefix. DuckLake stores a view
// without the name of its catalog, so `lake.merge_adjacent_files()` is stored, and later read, as the bare
// `merge_adjacent_files()`, which resolves inside the lake. The list that counts comes from the engine
// (`lakeFunctionsQuery`); this one is the fallback for an engine that cannot list its functions.
const CATALOG_MAINTENANCE_FALLBACK: ReadonlySet<string> = new Set([
  'merge_adjacent_files',
  'set_option',
  'set_commit_message',
  'expire_snapshots',
  'cleanup_old_files',
  'delete_orphaned_files',
  'flush_inlined_data',
  'rewrite_data_files',
  'add_data_files',
]);

// The names listed for one engine version; every read opens a fresh engine, and listing the functions is costly.
let listedFunctions: { readonly version: string; readonly names: ReadonlySet<string> } | undefined;

// The bare names of the lake functions that may change the lake, from the engine plus the fallback list.
export async function maintenanceFunctions(rows: Rows): Promise<ReadonlySet<string>> {
  const version = JSON.stringify((await rows(engineVersionQuery()))[0] ?? null);
  if (listedFunctions?.version === version) {
    return listedFunctions.names;
  }
  const listed = await rows(lakeFunctionsQuery()).catch(() => undefined);
  const names = new Set(
    [
      ...(listed ?? []).flatMap(([name]) =>
        typeof name === 'string' ? [foldIdentifier(name).replace(/^ducklake_/, '')] : [],
      ),
      ...CATALOG_MAINTENANCE_FALLBACK,
    ].filter((name) => !READ_ONLY_QUALIFIED.has(name)),
  );
  // A failed listing is asked again by the next read.
  if (listed) {
    listedFunctions = { version, names };
  }
  return names;
}

// Catalogs that hold built-in functions only.
const SYSTEM_CATALOGS: ReadonlySet<string> = new Set(['system', 'pg_catalog', 'information_schema']);

// The reason a view may not call the function; undefined when it may. A macro of the lake with the name of a
// maintenance function does not make the call harmless: the built-in function of the catalog wins over the macro.
// What a statement of the MCP tools may not call, a view may not call either (`writingFunction`): the lock of the
// configuration stops `enable_profiling` in the preview, but the session of the tools has none.
export function forbiddenBecause(
  name: string,
  maintenance: ReadonlySet<string>,
  tableFunction = true,
): string | undefined {
  if (changesLake(name) || maintenance.has(name)) {
    return 'which can change the lake or delete its files';
  }
  if (CHECKPOINT_FUNCTIONS.has(name)) {
    return 'which runs maintenance on the lake';
  }
  // They are table functions and table macros: an aggregate of the same name (`histogram`) binds no relation.
  if (tableFunction && DYNAMIC_SQL_FUNCTIONS.has(name)) {
    const because =
      'whose relation or SQL is given by a text that is not known before it runs, so it cannot be checked beforehand';
    return DESCRIBING_FUNCTIONS.has(name)
      ? `${because} (SELECT * FROM (DESCRIBE <relation>) gives the columns of a relation by its name)`
      : because;
  }
  // `quack_query` runs any SQL on a Quack server, with the token of the user who previews the view.
  if (isQuackFunction(name)) {
    return 'which talks to a Quack server and can run any SQL there with your token';
  }
  if (writingFunction(name)) {
    return 'which changes a setting of the session, makes the engine write a file or changes a database';
  }
  return undefined;
}

export interface Definition {
  /** `statement` is the statement of a tool, the root of its closure: a view without a name. */
  readonly kind: 'view' | 'macro' | 'statement';
  readonly schema: string;
  readonly name: string;
  /** Result of `json_serialize_sql`. */
  readonly ast: string | null;
  /** A view read at every version: the views it reads bind at the version that it is read at, so they are read at every one too. */
  readonly everyVersion?: boolean;
}

// Functions a stored statement calls and tables or views it reads, by lower-case name.
interface Uses {
  readonly calls: Set<string>;
  /** The functions that are called as a table function (`FROM f(...)`), which is how `query_table` and the like bind. */
  readonly tableCalls: Set<string>;
  /** Calls that name a catalog or schema (`lake.main.f`), as lower-case name paths, schema and catalog first. */
  readonly qualified: Set<readonly string[]>;
  readonly relations: Set<string>;
  /** The relations that are read `AT (VERSION => n)` or `AT (TIMESTAMP => t)`: any version of them may bind. */
  readonly versioned: Set<string>;
  /** References that reach a catalog other than the lake (`__ducklake_metadata_lake`, `memory`, ...), as shown. */
  readonly foreign: Set<string>;
}

function usesOf(ast: string | null, own: string): Uses | undefined {
  let parsed: unknown;
  try {
    parsed = ast === null ? undefined : JSON.parse(ast);
  } catch {
    // No readable parse tree: the caller cannot classify the statement.
    return undefined;
  }
  const statements = (parsed as { error?: unknown; statements?: unknown } | undefined)?.statements;
  const root = parsed as { error?: unknown } | undefined;
  // Several statements, a non-SELECT or unparsable text: nothing is known about what it does.
  if (root?.error !== false || !Array.isArray(statements) || statements.length !== 1) {
    return undefined;
  }
  const uses: Uses = {
    calls: new Set(),
    tableCalls: new Set(),
    qualified: new Set(),
    relations: new Set(),
    versioned: new Set(),
    foreign: new Set(),
  };
  const consider = (catalog: unknown, schema: unknown): void => {
    const foreign = foreignCatalog(
      typeof catalog === 'string' ? catalog : '',
      typeof schema === 'string' ? schema : '',
      own,
    );
    if (foreign !== undefined) {
      uses.foreign.add(foreign);
    }
  };
  const walk = (node: unknown): void => {
    if (Array.isArray(node)) {
      node.forEach(walk);
    } else if (typeof node === 'object' && node !== null) {
      const fields = node as Record<string, unknown>;
      // Names fold as DuckDB folds them, A to Z only, the same fold the catalog lookups use: with a Unicode fold a view
      // "Évil" would be looked up as "évil", never found, and never checked.
      if (typeof fields.function_name === 'string') {
        uses.calls.add(foldIdentifier(fields.function_name));
        const path = (fields.qualified_name as { path?: unknown } | undefined)?.path;
        if (Array.isArray(path) && path.length > 1 && path.every((part) => typeof part === 'string')) {
          uses.qualified.add(path.map((part: string) => foldIdentifier(part)));
        }
        consider(fields.catalog, fields.schema);
      }
      if (fields.type === 'TABLE_FUNCTION') {
        const called = (fields.function as { function_name?: unknown } | null)?.function_name;
        if (typeof called === 'string') uses.tableCalls.add(foldIdentifier(called));
      }
      if (fields.type === 'BASE_TABLE' && typeof fields.table_name === 'string') {
        uses.relations.add(foldIdentifier(fields.table_name));
        if (fields.at_clause) uses.versioned.add(foldIdentifier(fields.table_name));
        consider(fields.catalog_name, fields.schema_name);
      }
      // `SHOW name` holds the name only here, in no BASE_TABLE, and DuckDB binds a relation of that name before a setting; a
      // qualified name has its BASE_TABLE too, which carries the catalog.
      if (fields.type === 'SHOW_REF' && typeof fields.table_name === 'string' && fields.table_name !== '') {
        uses.relations.add(foldIdentifier(fields.table_name));
      }
      Object.values(fields).forEach(walk);
    }
  };
  walk(statements);
  return uses;
}

// Catalogs other than the lake that can hold user objects reached by a two-part name whose first part DuckDB resolves to
// a database (it tries a schema of the current catalog first, then a database): the DuckDB metadata file next to the
// lake, and the engine's own `memory` and `temp` catalogs.
const LOCAL_CATALOGS: ReadonlySet<string> = new Set(['memory', 'temp', foldIdentifier(METADATA)]);

/**
 * The catalog a reference reaches when that is not the lake and not a read-only system catalog, as it should be shown;
 * undefined when the reference stays in the lake, is unqualified, or is a built-in system catalog. `catalog` is the
 * database part of a three-part name (`db.schema.rel`); for a two-part name (`x.rel`) the engine may resolve `x` to a
 * database, so a `schema` that names another catalog is foreign too. Case-insensitive, as DuckDB folds ASCII.
 */
function foreignCatalog(catalog: string, schema: string, own: string): string | undefined {
  const folded = foldIdentifier(catalog);
  if (folded !== '') {
    return folded === own || SYSTEM_CATALOGS.has(folded) ? undefined : catalog;
  }
  const first = foldIdentifier(schema);
  return LOCAL_CATALOGS.has(first) && first !== own ? schema : undefined;
}

// The reason a qualified call is refused; undefined when it is a read-only function, a function of a system catalog or
// a macro of the lake (`macros` holds the folded names of the lake macros that exist). A maintenance function never
// gets here: its bare name is refused first, whether or not a macro carries the same name.
function qualifiedProblem(
  path: readonly string[],
  macros: ReadonlySet<string>,
  called: string,
): string | undefined {
  const name = path.at(-1) ?? '';
  if (READ_ONLY_QUALIFIED.has(name) || SYSTEM_CATALOGS.has(path[0] ?? '') || macros.has(name)) {
    return undefined;
  }
  return `which is reached through a catalog or schema name and may maintain ${called}`;
}

// The table functions of the modules that read a dataset by its path, by the start of their name. The files that DuckDB
// reads are refused by the engine itself in the sessions of the tools (`restrictFiles`, #458); a module reads by its own
// means, which the setting does not reach, so these stay a list.
const readsFile = (name: string): boolean => FILE_FUNCTION_PREFIXES.some((start) => name.startsWith(start));

interface Problem {
  readonly definition: Definition;
  readonly reason: string;
}

interface Closure {
  /** The closure holds a view or a macro of the lake besides the statement it started from: SQL stored in the catalog, which the trust in views is asked for. */
  readonly bound: boolean;
  readonly problem?: Problem;
  /** The folded names of every relation the views and macros of the closure read; tables among them are checked next. */
  readonly relations: ReadonlySet<string>;
  /** The table functions of the modules that read a dataset by its path, which the statement, its views and its macros call. */
  readonly files: ReadonlySet<string>;
}

/**
 * Where the closure reads the views and macros that it follows: the catalog of the lake (`LAKE_DEFINITIONS`), or DuckDB's
 * own catalog of a database without DuckLake (#512, `plain-definitions.ts`).
 */
export interface DefinitionSource {
  /** The folded name of the catalog that the definitions belong to: what reaches another catalog is refused. */
  readonly own: string;
  /** How a refusal names the catalog: "the lake". */
  readonly called: string;
  /**
   * A statement may reach no other catalog either: the MCP tools on a DuckDB database without DuckLake, whose shared
   * database holds what any of its editors attached (#512). By default only the views and macros may not.
   */
  readonly statementStaysInside?: true;
  /**
   * The definitions of the kinds at the snapshot `at` with one of the folded `names`, and every version of the views
   * named in `every`; none when nothing is asked for.
   */
  definitions(
    rows: Rows,
    at: string,
    kinds: readonly ('view' | 'macro')[],
    names: ReadonlySet<string>,
    every?: ReadonlySet<string>,
  ): Promise<Definition[]>;
}

// The definitions of the kinds at the snapshot `at` with one of the folded `names`, and every version of the views named
// in `every`, in one read; none when nothing is asked for.
async function definitions(
  rows: Rows,
  at: string,
  kinds: readonly ('view' | 'macro')[],
  names: ReadonlySet<string>,
  every: ReadonlySet<string> = new Set(),
): Promise<Definition[]> {
  if (names.size === 0 && every.size === 0) {
    return [];
  }
  const read = (wanted: readonly ('view' | 'macro')[]): Promise<readonly (readonly unknown[])[]> =>
    rows(
      wanted
        .map((kind) => (kind === 'view' ? viewsQuery(at, names, every) : macrosQuery(at, names)))
        .join(' UNION ALL '),
    );
  const result = await read(kinds).catch((cause: unknown) => {
    // Older DuckLake versions have no macros.
    if (/ducklake_macro/.test(String(cause)) && /does not exist/i.test(String(cause))) {
      const rest = kinds.filter((kind) => kind !== 'macro');
      return rest.length === 0 ? [] : read(rest);
    }
    throw cause;
  });
  return result.map(([kind, schema, name, ast]) => ({
    kind: kind === 'macro' ? 'macro' : 'view',
    schema: String(schema),
    name: String(name),
    ast: typeof ast === 'string' ? ast : null,
    everyVersion: kind !== 'macro' && every.has(foldIdentifier(String(name))),
  }));
}

/** The views and macros of the lake, read from its catalog tables at a snapshot. */
export const LAKE_DEFINITIONS: DefinitionSource = { own: LAKE, called: 'the lake', definitions };

// Where a closure starts: the one view that the preview reads, or a statement of the MCP tools, given as the result of
// `json_serialize_sql` for it.
type Start = { readonly schema: string; readonly name: string } | { readonly statement: string | null };

// The first level of the closure. A view of the preview is found in its schema; the views of the same name in other
// schemas are spare, followed only once a definition names them, as any other view.
async function startOf(rows: Rows, at: string, start: Start, source: DefinitionSource) {
  if ('statement' in start) {
    const root: Definition = { kind: 'statement', schema: '', name: '', ast: start.statement };
    return { view: undefined, level: [root], spare: [] as Definition[] };
  }
  const view = foldIdentifier(start.name);
  const named = await source.definitions(rows, at, ['view'], new Set([view]));
  const here = (definition: Definition): boolean => sameIdentifier(definition.schema, start.schema);
  return { view, level: named.filter(here), spare: named.filter((definition) => !here(definition)) };
}

const NO_NAMES: ReadonlySet<string> = new Set();

// What `SHOW`, `SHOW ALL`, `SHOW ALL TABLES` and `DESCRIBE` without a name show (a `SHOW_REF` over this name): the columns of
// every table and view, for which DuckDB binds every view of the lake without a name in the statement. A view over a file
// reads the file then, and one over a URL makes a request.
const EVERY_RELATION = '__show_tables_expanded';

// Why DuckDB gave no tree for a statement: its own message, as the engine says it (the error of a syntax error), or that
// of a statement that it cannot serialize, which is a PIVOT without the list of its IN clause. The position that the
// serializer gives is a byte offset, which is no character count for a text with other than ASCII letters before it, so it
// is left out.
function serializerError(ast: string | null): string {
  let error: { error_type?: unknown; error_message?: unknown } = {};
  try {
    error = (JSON.parse(ast ?? 'null') as typeof error | null) ?? {};
  } catch {
    // No answer at all: the generic reason below.
  }
  const message = typeof error.error_message === 'string' ? error.error_message : undefined;
  if (message === undefined) return 'DuckDB gave no tree of it that can be checked';
  if (/Only SELECT statements can be serialized/.test(message)) {
    return 'DuckDB cannot read it into a tree that can be checked (a PIVOT needs the list of its IN clause)';
  }
  const type =
    typeof error.error_type === 'string'
      ? `${error.error_type[0]?.toUpperCase()}${error.error_type.slice(1)} Error: `
      : '';
  return `${type}${message}`;
}

// The reason a definition may not run, from what its SQL reaches and calls; undefined when nothing in it is refused. A
// statement is judged for its calls only, not for the catalogs it reaches or the way it names a function.
function refusedBecause(
  definition: Definition,
  uses: Uses | undefined,
  maintained: ReadonlySet<string> | undefined,
  { called, statementStaysInside }: Pick<DefinitionSource, 'called' | 'statementStaysInside'>,
): string | undefined {
  const root = definition.kind === 'statement';
  if (!uses) {
    return root ? serializerError(definition.ast) : 'its SQL cannot be parsed into a single SELECT statement';
  }
  if (uses.relations.has(EVERY_RELATION)) {
    return `${root ? 'it' : 'its SQL'} lists the columns of every table and view (SHOW, SHOW ALL, SHOW ALL TABLES, DESCRIBE without a name), which binds every view of ${called} without naming one; SELECT * FROM (SHOW TABLES) lists the names, and SELECT * FROM (DESCRIBE <relation>) the columns of one relation`;
  }
  const [foreign] = uses.foreign;
  if (foreign !== undefined && root && statementStaysInside) {
    return `it reaches the catalog ${JSON.stringify(foreign.slice(0, 80))}, which is not ${called}: the tools read only ${called} of the connection, and what else is attached to it is not inspected`;
  }
  if (foreign !== undefined && !root) {
    return `its SQL reaches the catalog ${JSON.stringify(foreign.slice(0, 80))}, which is not ${called} (a relation or function of another catalog is not inspected and may change ${called} or read a server)`;
  }
  for (const call of uses.calls) {
    const because = forbiddenBecause(
      call,
      root ? NO_NAMES : (maintained ?? NO_NAMES),
      uses.tableCalls.has(call),
    );
    if (because) return `${root ? 'it' : 'its SQL'} calls ${JSON.stringify(call.slice(0, 80))}, ${because}`;
  }
  return undefined;
}

// The names that the next level asks the catalog for, as relations and as functions alike (views and macros are read
// together), and those read `AT`, of which every version is read; each name once.
interface Wanted {
  readonly requested: Set<string>;
  readonly requestedEvery: Set<string>;
  readonly names: Set<string>;
  readonly every: Set<string>;
}

function want(uses: Uses, wanted: Wanted, everyVersion = false): void {
  const ask = (name: string, asked: Set<string>, into: Set<string>): void => {
    if (!asked.has(name)) {
      asked.add(name);
      into.add(name);
    }
  };
  uses.calls.forEach((call) => ask(call, wanted.requested, wanted.names));
  for (const relation of uses.relations) {
    if (everyVersion || uses.versioned.has(relation)) ask(relation, wanted.requestedEvery, wanted.every);
    else ask(relation, wanted.requested, wanted.names);
  }
}

// The reason a qualified call of a view or macro is refused, once the macros they may name are known.
function qualifiedRefusal(
  parsed: readonly { definition: Definition; uses: Uses }[],
  macros: ReadonlySet<string>,
  called: string,
): Problem | undefined {
  for (const { definition, uses } of parsed) {
    if (definition.kind === 'statement') continue;
    for (const path of uses.qualified) {
      const because = qualifiedProblem(path, macros, called);
      if (because) {
        return {
          definition,
          reason: `its SQL calls ${JSON.stringify(path.join('.').slice(0, 80))}, ${because}`,
        };
      }
    }
  }
  return undefined;
}

// Follows the views and macros the start names, breadth first, fetching from the catalog only the definitions
// that the current level names (by folded name, in every schema), until the closure is complete: a lake with
// thousands of views costs as much as the few the view reaches; of a view that is read `AT` every version is read.
// Returns the first definition that cannot be checked or calls a forbidden function, and the relations the closure
// reads. `maintenance` is asked for once, when the first view or macro is read.
export async function closureOf(
  rows: Rows,
  at: string,
  start: Start,
  maintenance: () => Promise<ReadonlySet<string>>,
  source: DefinitionSource = LAKE_DEFINITIONS,
): Promise<Closure> {
  const relations = new Set<string>();
  const files = new Set<string>();
  const { view: viewName, level: first, spare } = await startOf(rows, at, start, source);
  let level = first;
  const wanted: Wanted = {
    requested: new Set(viewName === undefined ? [] : [viewName]),
    requestedEvery: new Set(),
    names: new Set(),
    every: new Set(),
  };
  const macros = new Set<string>();
  let bound = false;
  let maintained: ReadonlySet<string> | undefined;
  while (level.length > 0) {
    bound ||= level.some(({ kind }) => kind !== 'statement');
    if (level.some(({ kind }) => kind !== 'statement')) maintained ??= await maintenance();
    const parsed: { definition: Definition; uses: Uses }[] = [];
    const next: Definition[] = [];
    wanted.names.clear();
    wanted.every.clear();
    for (const definition of level) {
      const uses = usesOf(definition.ast, source.own);
      const reason = refusedBecause(definition, uses, maintained, source);
      if (reason || !uses) return { problem: { definition, reason: reason ?? '' }, bound, relations, files };
      uses.relations.forEach((relation) => relations.add(relation));
      uses.calls.forEach((call) => readsFile(call) && files.add(call));
      want(uses, wanted, definition.everyVersion);
      if (viewName !== undefined && uses.relations.has(viewName)) next.push(...spare.splice(0));
      parsed.push({ definition, uses });
    }
    const found = await source.definitions(rows, at, ['view', 'macro'], wanted.names, wanted.every);
    for (const { kind, name } of found) if (kind === 'macro') macros.add(foldIdentifier(name));
    next.push(...found);
    const problem = qualifiedRefusal(parsed, macros, source.called);
    if (problem) return { problem, bound, relations, files };
    level = next;
  }
  return { bound, relations, files };
}
