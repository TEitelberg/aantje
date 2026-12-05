// What a statement does, judged by DuckDB's tokens, so that a word in a string, a quoted name or a comment does not
// count. The CodeLens offers Analysis (EXPLAIN ANALYZE) by it, the SQL editor reloads the explorer by it, and the check
// while typing parses a statement on its own by it. What is not understood counts as writing.
import { foldIdentifier } from '../catalog/ddl';
import { isQuackFunction } from '../duckdb/quack';
import { WRITING_FUNCTION_PREFIXES, WRITING_PRAGMA_PREFIXES } from '../optional/sql';
import { changesLake, GLOBAL_LAKE_FUNCTIONS, LAKE_FUNCTIONS } from './ducklake';
import { closing, isClose, isDot, isOpen, isWord, keywordOf, unquote } from './tokens';
import type { SqlToken } from './tokens';

/** What the judgement reads of a token: the session's tokens count bytes, the editor's UTF-16 units. */
export type KindToken = Pick<SqlToken, 'type' | 'word'>;

/**
 * - `reads`: a query in which nothing writes; EXPLAIN ANALYZE can run it, and the catalog stays as it was.
 * - `keeps`: no query, but the catalog stays as it was: `SET`, `USE`, `BEGIN`, `SHOW`, `LOAD`, `EXPLAIN` without `ANALYZE`,
 *   a `PRAGMA` other than those of an optional module that change the lake.
 * - `writes`: anything else, also what is not understood; it may change the catalog.
 */
export type StatementKind = 'reads' | 'keeps' | 'writes';

// The first words of a query.
const QUERIES = new Set(['SELECT', 'WITH', 'FROM', 'VALUES', 'TABLE']);
// Writes that can be built on a query: INSERT ... SELECT, CREATE TABLE ... AS, COPY (SELECT ...) TO.
const WRITES_FROM_QUERY = new Set(['INSERT', 'CREATE', 'COPY']);
// The words between CREATE and the kind of object: CREATE OR REPLACE TEMP TABLE.
const CREATE_PREFIX = new Set(['OR', 'REPLACE', 'TEMP', 'TEMPORARY', 'PERSISTENT']);
// The first words of a statement that `json_serialize_sql` may serialize: a query, or one that shows a query.
const SERIALIZED = new Set([...QUERIES, 'DESCRIBE', 'SUMMARIZE', 'SHOW']);
// Statements that leave the catalog as it is, whatever follows them. EXPLAIN and SUMMARIZE are judged by what they run.
const KEEPS_CATALOG = new Set([
  'DESCRIBE',
  'SHOW',
  'PRAGMA',
  'SET',
  'RESET',
  'USE',
  'BEGIN',
  'START',
  'ROLLBACK',
  'ABORT',
  'LOAD',
  'INSTALL',
]);

// The PRAGMAs that write, by the start of their name: those of an optional module that change the lake (#155). Every
// other PRAGMA keeps the catalog.

// Keywords that write or do more than read, wherever they stand: in a CTE, in a subquery.
const WRITING_KEYWORDS = new Set([
  'INSERT',
  'UPDATE',
  'DELETE',
  'MERGE',
  'TRUNCATE',
  'CREATE',
  'DROP',
  'ALTER',
  'COPY',
  'ATTACH',
  'DETACH',
  'CALL',
  'CHECKPOINT',
  'VACUUM',
  'EXPORT',
  'IMPORT',
  'INSTALL',
  'LOAD',
]);

/** What a function that counts as writing changes: only the session, or a catalog (the lake, or one elsewhere). */
type Effect = 'session' | 'catalog';

// Functions that change state inside a query: the sequences; the functions that run SQL given as a string (`query`,
// `json_execute_serialized_sql`) or call a function that is given by its name (the external resources, whose deleter,
// create and other functions are named in a string); the procedures of DuckLake, the global ones and those behind
// the lake's name (`lake.merge_adjacent_files()`); and the functions that change a setting of the session or make the
// engine write a file on its own (#229): `enable_profiling` makes every later statement write its profile to the file
// that the call names, `enable_logging` writes the log into a directory, `write_log` and `truncate_duckdb_logs` change
// the log, the checkpoints write the database files, the grammar extensions change the parser, and `setseed` fixes the
// seed of `random()` for every later statement of the session, which no `ROLLBACK` undoes (#291). Of the extensions
// of the catalog kinds: the functions that run SQL given as text on another database (`postgres_query`,
// `postgres_execute`, `sqlite_query`), those that change the pool of connections, the pins and the cache of PostgreSQL
// or attach a SQLite file (`sqlite_attach` creates views in the session), and every function of the quack extension
// (`isQuackFunction`). Counted as writing on doubt, because no call of them could be run here: `ducklake_commit`, which
// seems to be the commit of a lake on a server, the grammar extensions and `load_aws_credentials` of the aws extension,
// which is not cached for the tests. A PRAGMA or a SET does the same, but it is no query and is never taken as a read.
//
// Only the functions of the profiler and of the log, and `setseed`, change nothing but the session (#258): the profiler
// writes only a file whose name ends as its format, the log only to memory, the terminal or two CSV files in a
// directory, and the seed lives in the memory of the connection. Every other
// one may change a catalog: `checkpoint()` of the lake writes a snapshot, `nextval` of a sequence in an attached DuckDB
// file changes that file, `sqlite_attach` runs the SQL of the views of the SQLite file on a connection of its own (a
// file whose view text holds an INSERT wrote into the lake), and `postgres_configure_pool` takes a statement that
// PostgreSQL runs. Kept on this side by doubt, because no call of them could be run here: the grammar extensions (this
// build registers none), the cache and the pins of PostgreSQL, and `load_aws_credentials`.
const named = (effect: Effect, names: Iterable<string>): [string, Effect][] =>
  [...names].map((name) => [name, effect]);

export const WRITING_FUNCTIONS: ReadonlyMap<string, Effect> = new Map([
  ...named('catalog', [
    'nextval',
    'setval',
    'query',
    'json_execute_serialized_sql',
    'destroy_external_resource',
    'create_external_resource',
    'register_external_resource',
    'register_external_resource_type',
    'deregister_external_resource',
    'checkpoint',
    'force_checkpoint',
    'add_grammar_extension',
    'remove_grammar_extension',
    'ducklake_commit',
    'postgres_query',
    'postgres_execute',
    'postgres_configure_pool',
    'postgres_clear_cache',
    'postgres_pin_connection',
    'postgres_close_pinned_connection',
    'sqlite_query',
    'sqlite_attach',
    'load_aws_credentials',
    ...[...GLOBAL_LAKE_FUNCTIONS, ...LAKE_FUNCTIONS]
      .filter(({ procedure }) => procedure)
      .map(({ name }) => name),
  ]),
  ...named('session', [
    'enable_profiling',
    'disable_profiling',
    'enable_logging',
    'disable_logging',
    'truncate_duckdb_logs',
    'write_log',
    'setseed',
  ]),
]);

// A function that changes state inside a query, whatever module it belongs to. Of DuckLake every `ducklake_` function
// but the read-only ones counts, also one that a later version adds.
const changesState = (name: string): boolean =>
  WRITING_FUNCTIONS.has(name) || isQuackFunction(name) || changesLake(name);

// A function that changes state and may change a catalog: every one but those that change only the session.
const changesSomeCatalog = (name: string): boolean =>
  changesState(name) && WRITING_FUNCTIONS.get(name) !== 'session';

/** The first word of a statement in upper case, past opening parentheses: `(SELECT 1)` is a SELECT. */
export function firstKeyword(tokens: readonly KindToken[]): string | undefined {
  return keywordOf(tokens.find((token) => !isOpen(token)));
}

// The folded name of the function that the token at `index` calls: a word or a quoted name before an opening parenthesis.
// A schema before the name (`main.my_macro(`) is a token of its own and does not count.
function calledName(tokens: readonly KindToken[], index: number): string | undefined {
  const token = tokens[index];
  return token !== undefined && isWord(token) && isOpen(tokens[index + 1])
    ? foldIdentifier(unquote(token.word))
    : undefined;
}

// Whether a token is a call of a function that `matches` the folded name of.
function callsFunction(
  tokens: readonly KindToken[],
  index: number,
  matches: (name: string) => boolean,
): boolean {
  const name = calledName(tokens, index);
  return name !== undefined && matches(name);
}

/**
 * The folded names of the functions that a token list calls, each once, in the order of the first call: the words and
 * quoted names before an opening parenthesis, outside comments and strings. A table macro or a view that wraps a
 * function hides it, and a keyword, a type or a table with its columns before a parenthesis (`IN (`, `DECIMAL(10, 2)`,
 * `INSERT INTO t (a)`) is named too. The modules test the list for the functions that earn their buttons on the results
 * page.
 */
export function calledFunctions(tokens: readonly KindToken[]): string[] {
  return [...new Set(tokens.flatMap((_, index) => calledName(tokens, index) ?? []))];
}

// A call of a function of an optional module that changes its dataset, by the start of its name (#206).
const writesInModule = (name: string): boolean =>
  WRITING_FUNCTION_PREFIXES.some((start) => name.startsWith(start));

/**
 * Whether a call of the function (by its folded name) counts as writing: a statement that calls it is no read, and a
 * view or macro that calls it is not run. The one rule of the check of a statement and of the check of the views and
 * macros that it binds (`closureOf`), so that a function named in one is named in the other (#247).
 */
export const writingFunction = (name: string): boolean => changesState(name) || writesInModule(name);

const hasWritingKeyword = (tokens: readonly KindToken[]): boolean =>
  tokens.some((token) => WRITING_KEYWORDS.has(keywordOf(token) ?? ''));

/** Whether a token list holds a keyword that writes, or calls a function that does. Fails closed on doubt. */
export function writes(tokens: readonly KindToken[]): boolean {
  return (
    hasWritingKeyword(tokens) || tokens.some((_, index) => callsFunction(tokens, index, writingFunction))
  );
}

/**
 * Whether a query writes through the functions of an optional module and in no other way: no writing keyword, no
 * sequence, no procedure of the lake. Such a statement changes the module's dataset, not the lake (#206).
 */
export function writesOnlyInModule(tokens: readonly KindToken[]): boolean {
  const first = firstKeyword(tokens);
  if (first === undefined || !(QUERIES.has(first) || first === 'EXPLAIN' || first === 'SUMMARIZE'))
    return false;
  return (
    !hasWritingKeyword(tokens) &&
    !tokens.some((_, index) => callsFunction(tokens, index, changesState)) &&
    tokens.some((_, index) => callsFunction(tokens, index, writesInModule))
  );
}

/**
 * Whether a query changes the session and nothing else (#258): no writing keyword, no call of a function that may change
 * a catalog or of a module, and a call of one that changes only the session. The statement still counts as writing for
 * `statementKind`, so the tools refuse it and no Analysis runs it; only the editor's question for a commit message and the
 * reload of the explorer are left out, because no snapshot comes of it.
 */
export function changesOnlySession(tokens: readonly KindToken[]): boolean {
  const first = firstKeyword(tokens);
  if (first === undefined || !(QUERIES.has(first) || first === 'EXPLAIN' || first === 'SUMMARIZE'))
    return false;
  const calls = (matches: (name: string) => boolean): boolean =>
    tokens.some((_, index) => callsFunction(tokens, index, matches));
  return (
    !hasWritingKeyword(tokens) &&
    !calls(changesSomeCatalog) &&
    !calls(writesInModule) &&
    calls((name) => WRITING_FUNCTIONS.get(name) === 'session')
  );
}

// EXPLAIN ANALYZE, or ANALYZE among the options of EXPLAIN (...): DuckDB runs the statement.
function analyzes(tokens: readonly KindToken[]): boolean {
  const at = tokens.findIndex((token) => keywordOf(token) === 'EXPLAIN');
  const next = tokens[at + 1];
  const analyze = (token: KindToken): boolean => ['ANALYZE', 'ANALYSE'].includes(keywordOf(token) ?? '');
  if (next && analyze(next)) return true;
  if (!isOpen(next)) return false;
  const end = closing(tokens, at + 1);
  return tokens.slice(at + 2, end < 0 ? undefined : end).some(analyze);
}

// A PRAGMA whose name starts as one of `WRITING_PRAGMAS`.
function writingPragma(tokens: readonly KindToken[]): boolean {
  const name = tokens[tokens.findIndex((token) => !isOpen(token)) + 1];
  if (!name || !isWord(name)) return false;
  const folded = foldIdentifier(unquote(name.word));
  return WRITING_PRAGMA_PREFIXES.some((start) => folded.startsWith(start));
}

/** What a statement does; see `StatementKind`. */
export function statementKind(tokens: readonly KindToken[]): StatementKind {
  const first = firstKeyword(tokens);
  if (first === undefined) return 'writes';
  if (QUERIES.has(first)) return writes(tokens) ? 'writes' : 'reads';
  if (first === 'EXPLAIN') return analyzes(tokens) && writes(tokens) ? 'writes' : 'keeps';
  if (first === 'SUMMARIZE') return writes(tokens) ? 'writes' : 'keeps';
  if (first === 'PRAGMA') return writingPragma(tokens) ? 'writes' : 'keeps';
  return KEEPS_CATALOG.has(first) ? 'keeps' : 'writes';
}

/** Whether the statement runs a query: it is one, or a write built on one; a view or a macro only stores its query. */
export function runsQuery(tokens: readonly KindToken[]): boolean {
  const first = firstKeyword(tokens);
  if (first === undefined) return false;
  if (QUERIES.has(first)) return true;
  if (!WRITES_FROM_QUERY.has(first)) return false;
  if (first === 'CREATE') {
    const kind = tokens.slice(1).find((token) => !CREATE_PREFIX.has(keywordOf(token) ?? ''));
    if (keywordOf(kind) !== 'TABLE') return false;
  }
  return tokens.some(
    (token, index) =>
      keywordOf(token) === 'SELECT' ||
      (keywordOf(token) === 'AS' && QUERIES.has(keywordOf(tokens[index + 1]) ?? '')),
  );
}

/** Whether `json_serialize_sql` may serialize a statement that starts with the keyword (DuckDB serializes no other). */
export function isSerialized(keyword: string): boolean {
  return SERIALIZED.has(keyword);
}

/**
 * A statement that hits every row of a table or drops an object, and the object as the statement names it: an UPDATE
 * or DELETE without WHERE, a TRUNCATE (`RowsWrite`), or a DROP of a table, view, macro or schema (`DropWrite`).
 */
export type UnfilteredWrite = RowsWrite | DropWrite;

/** An UPDATE or DELETE without WHERE, or a TRUNCATE: every row of the table goes or changes. */
export interface RowsWrite {
  readonly keyword: 'UPDATE' | 'DELETE' | 'TRUNCATE';
  readonly target: string;
  /** The parts of the name without their quotes, for the lookup in the catalog. */
  readonly parts: readonly string[];
}

/** The kind of object after DROP, as DuckDB's grammar writes it; `FUNCTION` drops a macro too. */
export type DroppedKind = 'TABLE' | 'VIEW' | 'MACRO' | 'MACRO TABLE' | 'FUNCTION' | 'SCHEMA';

/** A DROP of a table, view, macro or schema. */
export interface DropWrite {
  readonly keyword: 'DROP';
  readonly object: DroppedKind;
  readonly target: string;
  /** The parts of the name without their quotes, for the lookup in the catalog. */
  readonly parts: readonly string[];
  readonly ifExists: boolean;
}

// The keywords that start the statement of a WITH: the first of them outside parentheses is it.
const STATEMENT_WORDS = new Set(['SELECT', 'FROM', 'VALUES', 'TABLE', 'INSERT', 'UPDATE', 'DELETE', 'MERGE']);
// The kinds after DROP that the question covers; `MACRO TABLE` is MACRO followed by TABLE.
const DROPPED = new Set(['TABLE', 'VIEW', 'MACRO', 'FUNCTION', 'SCHEMA']);

/**
 * The statement that hits every row of a table or drops an object (see `UnfilteredWrite`), judged by the tokens as
 * `statementKind` is; undefined for any other statement. An UPDATE or DELETE (also after a WITH) counts when it has no
 * WHERE outside parentheses, or one that is always true (`WHERE true`, `WHERE 1 = 1`).
 */
export function unfilteredWrite(all: readonly KindToken[]): UnfilteredWrite | undefined {
  // A comment between the words, as in `DROP /* old */ TABLE t`, is no word of the statement.
  const tokens = all.filter((token) => token.type !== 'COMMENT');
  const first = keywordOf(tokens[0]);
  if (first === 'TRUNCATE') {
    const name = nameAt(tokens, keywordOf(tokens[1]) === 'TABLE' ? 2 : 1);
    return name && { keyword: 'TRUNCATE', ...name };
  }
  return first === 'DROP' ? droppedObject(tokens) : rowsWithoutWhere(tokens);
}

// DROP <kind> [IF EXISTS] <name>, for the kinds of `DROPPED`.
function droppedObject(tokens: readonly KindToken[]): DropWrite | undefined {
  const kind = keywordOf(tokens[1]) ?? '';
  if (!DROPPED.has(kind)) return undefined;
  const table = kind === 'MACRO' && keywordOf(tokens[2]) === 'TABLE';
  let at = table ? 3 : 2;
  const ifExists = keywordOf(tokens[at]) === 'IF' && keywordOf(tokens[at + 1]) === 'EXISTS';
  if (ifExists) at += 2;
  const name = nameAt(tokens, at);
  const object = (table ? 'MACRO TABLE' : kind) as DroppedKind;
  return name && { keyword: 'DROP', object, ...name, ifExists };
}

// The name that starts at `index`: words joined by dots, as written and in parts without their quotes.
function nameAt(
  tokens: readonly KindToken[],
  index: number,
): { readonly target: string; readonly parts: string[] } | undefined {
  const written: string[] = [];
  const parts: string[] = [];
  for (let at = index, part = tokens[at]; part && isWord(part); at += 2, part = tokens[at]) {
    written.push(part.word);
    parts.push(unquote(part.word));
    const next = tokens[at + 1];
    if (!next || !isDot(next)) break;
    written.push(next.word);
  }
  return parts.length === 0 ? undefined : { target: written.join(''), parts };
}

// The UPDATE or DELETE without a WHERE that filters.
function rowsWithoutWhere(tokens: readonly KindToken[]): RowsWrite | undefined {
  let depth = 0;
  const outside = tokens.map((token) => {
    if (isOpen(token)) depth++;
    else if (isClose(token)) depth--;
    return depth === 0 && !isClose(token);
  });
  const at = tokens.findIndex(
    (token, index) => outside[index] && STATEMENT_WORDS.has(keywordOf(token) ?? ''),
  );
  const keyword = keywordOf(tokens[at]);
  if (keyword !== 'UPDATE' && keyword !== 'DELETE') return undefined;
  let name = at + 1;
  if (keyword === 'DELETE' && keywordOf(tokens[name++]) !== 'FROM') return undefined;
  if (keyword === 'UPDATE' && keywordOf(tokens[name]) === 'ONLY') name++;
  const found = nameAt(tokens, name);
  if (found === undefined) return undefined;
  const where = tokens.findIndex(
    (token, index) => index > at && outside[index] && keywordOf(token) === 'WHERE',
  );
  if (where >= 0 && !alwaysTrue(conditionOf(tokens.slice(where + 1)))) return undefined;
  return { keyword, ...found };
}

// The condition of a WHERE: up to RETURNING, without parentheses around all of it.
function conditionOf(tokens: readonly KindToken[]): readonly KindToken[] {
  const end = tokens.findIndex((token) => keywordOf(token) === 'RETURNING');
  let condition = end < 0 ? tokens : tokens.slice(0, end);
  while (isOpen(condition[0]) && closing(condition, 0) === condition.length - 1) {
    condition = condition.slice(1, -1);
  }
  return condition;
}

// `true`, or a literal compared with the same literal (`1 = 1`, `'a' = 'a'`).
function alwaysTrue(condition: readonly KindToken[]): boolean {
  const [left, operator, right] = condition;
  if (condition.length === 1) return keywordOf(left) === 'TRUE';
  return (
    condition.length === 3 &&
    operator?.word === '=' &&
    (left?.type === 'NUMBER_LITERAL' || left?.type === 'STRING_LITERAL') &&
    left.type === right?.type &&
    left.word === right.word
  );
}
