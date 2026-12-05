// The questions of the SQL editor before a run changes the lake: an UPDATE or DELETE without WHERE, a TRUNCATE or a
// DROP of a table, view, macro or schema, and the commit message of the snapshots. They guard against mistakes and
// record why; what a user may change is decided by the catalog database and the storage. The session asks them through
// the hooks of `RunOptions`, so a read-only session and a run of the MCP tools never get here.
import { quoteLiteral } from '../catalog/ddl';
import { commitAuthorOf } from './commit-message';
import type { RunOptions, SqlSession } from './session';
import type { DroppedKind, UnfilteredWrite } from './statement-kind';

/** What a dropped schema holds, counted in the session. */
export interface SchemaContents {
  readonly tables: number;
  readonly views: number;
  readonly macros: number;
}

/** What the question shows of a statement that hits every row or drops an object. */
export type UnfilteredQuestion = UnfilteredWrite & {
  /** The rows of its table (UPDATE, DELETE, TRUNCATE, DROP TABLE), undefined when the count took too long. */
  readonly rows?: number | undefined;
  /** What a dropped schema holds, undefined when the count took too long. */
  readonly contents?: SchemaContents | undefined;
  /**
   * Whether what it hits is in a DuckLake catalog, whose snapshots keep the way back; false for another catalog (an
   * attached database, a temporary table, the tables of a module), undefined when a lookup took too long.
   */
  readonly lake?: boolean | undefined;
  /** The statements of the run that ran before it. */
  readonly ran: number;
};

/** `session`: run it and every further one of this session without asking. */
export type UnfilteredAnswer = 'run' | 'session' | 'cancel';

export interface GuardUi {
  /** The modal question before an UPDATE or DELETE without WHERE, a TRUNCATE or a DROP; without it, nothing is asked. */
  confirmUnfilteredWrite?(question: UnfilteredQuestion): Promise<UnfilteredAnswer>;
  /**
   * The commit message of a run, empty by default, with the last messages of the connection to pick from: the text
   * (empty for none), or undefined when cancelled. Without it, nothing is asked.
   */
  askCommitMessage?(recent: readonly string[]): Promise<string | undefined>;
}

/** The settings of the questions, read at every run. */
export interface RunSettings {
  /** `aantje.sql.confirmUnfilteredWrites`. */
  readonly confirmUnfilteredWrites: boolean;
  /** `aantje.sql.askCommitMessage`. */
  readonly askCommitMessage: boolean;
  /** `aantje.commitAuthor`; empty means the user of the connection. */
  readonly commitAuthor: string;
}

export const DEFAULT_RUN_SETTINGS: RunSettings = {
  confirmUnfilteredWrites: true,
  askCommitMessage: true,
  commitAuthor: '',
};

/** The settings from the configuration section `aantje`; anything but `false` keeps a question on. */
export function runSettingsOf(read: (key: string) => unknown): RunSettings {
  const author = read('commitAuthor');
  return {
    confirmUnfilteredWrites: read('sql.confirmUnfilteredWrites') !== false,
    askCommitMessage: read('sql.askCommitMessage') !== false,
    commitAuthor: typeof author === 'string' ? author : '',
  };
}

/** The last commit messages per connection (the Query History keeps them). */
export interface CommitMessageStore {
  recentMessages(connectionId: string): readonly string[];
  rememberMessage(connectionId: string, message: string): Promise<void>;
}

interface GuardPorts {
  readonly ui: GuardUi;
  readonly settings: RunSettings;
  readonly session: Pick<SqlSession, 'mode'>;
  /** The connection of the run: its id keeps the recent commit messages, a PostgreSQL user is their author. */
  readonly profile: { readonly id: string; readonly kind: string; readonly user?: string };
  readonly messages: CommitMessageStore | undefined;
  /** False for a run that changes no lake whatever its statements say (Run to File): no commit message. */
  readonly commits: boolean;
  /** Aborted by a Cancel of the run; a guard that cancels aborts it too, so that the run ends as cancelled. */
  readonly control: AbortController;
  /** "Run Anyway for This Session" was chosen in this session. */
  readonly confirmed: { value: boolean };
}

/** The hooks of a run: none in a read-only session; each only with its setting on and its question in the UI. */
export function runGuards(ports: GuardPorts): Pick<RunOptions, 'confirmUnfiltered' | 'commitMessage'> {
  if (ports.session.mode === 'read-only') return {};
  return { ...unfilteredGuard(ports), ...commitMessageGuard(ports) };
}

function unfilteredGuard({
  ui,
  settings,
  control,
  confirmed,
}: GuardPorts): Pick<RunOptions, 'confirmUnfiltered'> {
  if (!settings.confirmUnfilteredWrites || !ui.confirmUnfilteredWrite) return {};
  const ask = ui.confirmUnfilteredWrite.bind(ui);
  return {
    confirmUnfiltered: async (write, look) => {
      if (confirmed.value) return true;
      const scope = await scopeOf(write, look);
      // A DROP ... IF EXISTS of an object that is not there drops nothing.
      if (scope === undefined) return true;
      if (control.signal.aborted) return false;
      const answer = await ask({ ...write, ...scope });
      if (answer === 'session') confirmed.value = true;
      if (answer === 'cancel') control.abort();
      return answer !== 'cancel';
    },
  };
}

function commitMessageGuard({
  commits,
  ui,
  settings,
  profile,
  messages,
  control,
}: GuardPorts): Pick<RunOptions, 'commitMessage'> {
  if (!commits || !settings.askCommitMessage || !ui.askCommitMessage) return {};
  const ask = ui.askCommitMessage.bind(ui);
  return {
    commitMessage: async () => {
      const answer = await ask(messages?.recentMessages(profile.id) ?? []);
      if (answer === undefined) {
        control.abort();
        return undefined;
      }
      const message = answer.trim();
      if (message === '') return null;
      await messages?.rememberMessage(profile.id, message);
      return { author: commitAuthorOf(settings.commitAuthor, profile), message };
    },
  };
}

/** A query of the question, run in the session of the statements: its rows, or undefined when it failed or took too long. */
type Look = (sql: string) => Promise<readonly (readonly unknown[])[] | undefined>;

type Scope = Pick<UnfilteredQuestion, 'rows' | 'contents' | 'lake'>;

/**
 * What the statement hits, asked of DuckDB in the session, so inside its transaction: the rows of the table, or what a
 * schema holds. Undefined for a DROP ... IF EXISTS of an object that the catalog does not have. A lookup that gives
 * nothing ends the lookups, since one that took too long may still run: the question then goes without the number.
 */
async function scopeOf(write: UnfilteredWrite, look: Look): Promise<Scope | undefined> {
  const scope = await reachOf(write, look);
  if (scope === undefined) return undefined;
  const stalled =
    ('rows' in scope && scope.rows === undefined) || ('contents' in scope && scope.contents === undefined);
  return stalled ? scope : { ...scope, lake: await lakeOf(write, look) };
}

// The rows of the table or what the schema holds; undefined for a DROP ... IF EXISTS of what is not there.
async function reachOf(write: UnfilteredWrite, look: Look): Promise<Scope | undefined> {
  if (write.keyword !== 'DROP') return { rows: await countOf(write.target, look) };
  if (write.object === 'SCHEMA') {
    const found = (await look(contentsQuery(write.parts)))?.[0]?.map(Number);
    if (!found) return { contents: undefined };
    const [schemas = 1, tables = 0, views = 0, macros = 0] = found;
    return write.ifExists && schemas === 0 ? undefined : { contents: { tables, views, macros } };
  }
  if (write.ifExists) {
    const found = await look(existsQuery(write.object, write.parts));
    if (found === undefined) return write.object === 'TABLE' ? { rows: undefined } : {};
    // The count of a table that is not there would fail and abort an open transaction.
    if (Number(found[0]?.[0]) === 0) return undefined;
  }
  return write.object === 'TABLE' ? { rows: await countOf(write.target, look) } : {};
}

async function countOf(target: string, look: Look): Promise<number | undefined> {
  const value = (await look(`SELECT count(*) FROM ${target}`))?.[0]?.[0];
  return value === undefined ? undefined : Number(value);
}

// Names compare as DuckDB does, A to Z in either case; `lower` folds other letters too, which can only find more.
const sameName = (column: string, name: string): string => `lower(${column}) = lower(${quoteLiteral(name)})`;

// The catalog function and its column of names, for each kind of object that a DROP names.
const LISTS: Readonly<Record<Exclude<DroppedKind, 'SCHEMA'>, readonly [string, string]>> = {
  TABLE: ['duckdb_tables() WHERE true', 'table_name'],
  VIEW: ['duckdb_views() WHERE NOT internal', 'view_name'],
  MACRO: ["duckdb_functions() WHERE function_type = 'macro' AND NOT internal", 'function_name'],
  FUNCTION: ["duckdb_functions() WHERE function_type = 'macro' AND NOT internal", 'function_name'],
  'MACRO TABLE': ["duckdb_functions() WHERE function_type = 'table_macro' AND NOT internal", 'function_name'],
};

/**
 * Counts the objects of the kind and name in any catalog of the session. A name without a schema or catalog is looked
 * for everywhere and one of two parts in a schema or catalog of that name, so that the lookup finds rather more than
 * DuckDB would drop: the question is asked once too often rather than once too few.
 */
function existsQuery(object: keyof typeof LISTS, parts: readonly string[]): string {
  const [list, column] = LISTS[object];
  return `SELECT count(*) FROM ${list} AND ${objectConditions(column, parts).join(' AND ')}`;
}

// The conditions on the name of an object, as `existsQuery` describes them.
function objectConditions(column: string, parts: readonly string[]): string[] {
  const [name = '', schema, catalog] = parts.toReversed();
  const conditions = [sameName(column, name)];
  if (catalog !== undefined) conditions.push(sameName('database_name', catalog));
  if (schema !== undefined) {
    conditions.push(
      catalog === undefined
        ? `(${sameName('schema_name', schema)} OR ${sameName('database_name', schema)})`
        : sameName('schema_name', schema),
    );
  }
  return conditions;
}

/**
 * Whether every object that the lookup of `existsQuery` finds (a schema: its catalog) is in a DuckLake catalog, as
 * DuckDB names the type of each attached database; undefined when the lookup gave nothing.
 */
async function lakeOf(write: UnfilteredWrite, look: Look): Promise<boolean | undefined> {
  const found = (await look(lakeQuery(write)))?.[0];
  if (!found) return undefined;
  const [inLakes = 0, all = 0] = found.map(Number);
  return all > 0 && inLakes === all;
}

function lakeQuery(write: UnfilteredWrite): string {
  const counts = "count(*) FILTER (WHERE d.type = 'ducklake'), count(*)";
  const object = write.keyword === 'DROP' ? write.object : 'TABLE';
  if (object === 'SCHEMA') {
    const [, catalog] = write.parts.toReversed();
    const which =
      catalog === undefined ? 'database_name = current_database()' : sameName('database_name', catalog);
    return `SELECT ${counts} FROM duckdb_databases() d WHERE ${which}`;
  }
  const [list, column] = LISTS[object];
  const names = objectConditions(column, write.parts).join(' AND ');
  return `SELECT ${counts} FROM (SELECT DISTINCT database_name FROM ${list} AND ${names}) o JOIN duckdb_databases() d USING (database_name)`;
}

/**
 * Whether the schema exists, and its tables, views and macros (a macro with overloads once). A schema without a catalog
 * is one of the current catalog, as DuckDB drops it.
 */
function contentsQuery(parts: readonly string[]): string {
  const [schema = '', catalog] = parts.toReversed();
  const inSchema = `${sameName('schema_name', schema)} AND ${catalog === undefined ? 'database_name = current_database()' : sameName('database_name', catalog)}`;
  const count = (from: string, what = 'count(*)'): string => `(SELECT ${what} FROM ${from} AND ${inSchema})`;
  return `SELECT ${[
    count('duckdb_schemas() WHERE true'),
    count('duckdb_tables() WHERE true'),
    count('duckdb_views() WHERE NOT internal'),
    count(
      "duckdb_functions() WHERE function_type IN ('macro', 'table_macro') AND NOT internal",
      'count(DISTINCT function_name)',
    ),
  ].join(', ')}`;
}
