// The MCP tools that hand a statement to DuckDB: explain (EXPLAIN, which runs nothing), explain_analyze (Analysis),
// profile (Statistics) and sample_rows. They run in the MCP session of the connection, never in the session of a SQL
// editor; the last three only run a statement that reads. Free of the VS Code API.
import * as z from 'zod';
import { quoteLiteral } from '../catalog/ddl';
import { isInMemory } from '../connections/profile';
import { isAantjeError } from '../errors';
import type { SqlTokenizer } from '../dependencies/parser';
import type { RunAround } from '../sql/editor';
import { catalogKeepsSnapshot, transactionSnapshot } from '../data/guard/queries';
import { plainDefinitions } from '../data/guard/plain-definitions';
import { closureOf, LAKE_DEFINITIONS, maintenanceFunctions } from '../data/guard/view-closure';
import { analysis, profiler } from '../sql/profile';
import type { RunOptions, SqlEvent, SqlSession } from '../sql/session';
import type { ProfileReport } from '../tips/collect';
import type { Tip } from '../tips/model';
import { ToolError } from './catalog';
import type { OpenCatalog } from './catalog';
import type { ModuleConnectionRef } from '../sql/editor-ports';
import type { McpSessions } from './sessions';
import { findPlaceholders, replacePlaceholders, withoutDefault } from '../sql/parameters';
import { textTokens } from '../sql/script';
import { oneStatement } from './statements';
import type { CheckedStatement } from './statements';

/**
 * The event with the secrets of the connection masked in the text of its rows, as the messages are (#427): a statement
 * over `duckdb_secrets()` or a table that holds a key would hand the key id to the client in the rows.
 */
export function withMaskedRows(event: SqlEvent, mask: (text: string) => string): SqlEvent {
  return event.kind === 'resultSet'
    ? {
        ...event,
        rows: event.rows.map((row) => row.map((value) => (typeof value === 'string' ? mask(value) : value))),
      }
    : event;
}

/** The most characters of a plan, a profile or the rows that a result holds. */
export const MAX_RESULT_CHARACTERS = 256 * 1024;
/** EXPLAIN answers with a row or two. */
const EXPLAIN_ROWS = 10;

export interface ExecuteEnv {
  readonly sessions: McpSessions;
  readonly tokenizer: SqlTokenizer;
  /** Whether the user trusts the views of the connection; `confirm` asks in VS Code and throws on a decline. */
  readonly trust: {
    trusted(profile: OpenCatalog['profile']): boolean;
    confirm(profile: OpenCatalog['profile']): Promise<void>;
  };
  /** The performance tips of a plan or a profile of the connection, as Analysis and Statistics show them. */
  readonly tips: (connectionId: string) => (report: ProfileReport) => Promise<readonly Tip[]>;
  /** `aantje.queryTimeoutSeconds` in ms; the setting cannot switch the limit off (#393). */
  readonly timeoutMs: () => number;
  /** The rows that profile reads of a result, as Statistics in the SQL editor does (`aantje.sql.maxRows`). */
  readonly resultRows: () => number;
  /** `aantje.mcp.maxRows`: 0 returns no rows. */
  readonly sampleRows: () => number;
}

const TIP = z.object({
  kind: z.string(),
  title: z.string(),
  facts: z.array(z.string()),
  advice: z.string(),
  script: z.string().optional(),
});

const BASE = {
  connection: z.string(),
  statement: z.string(),
  elapsedMs: z.number(),
};

/** A JSON document of DuckDB, parsed; as cut text when it is too large. */
const DOCUMENT = {
  /** Null when the document was too large: then `text` holds its start. */
  json: z.unknown().nullable(),
  text: z.string().optional(),
  truncated: z.boolean(),
};

export const EXPLAINED = z.object({ ...BASE, plan: z.object(DOCUMENT) });
export const ANALYZED = z.object({ ...BASE, plan: z.object(DOCUMENT), tips: z.array(TIP) });
export const PROFILED = z.object({
  ...BASE,
  profile: z.object(DOCUMENT),
  tips: z.array(TIP),
  rowsRead: z.number(),
  resultCut: z.boolean(),
});
export const SAMPLED = z.object({
  ...BASE,
  columns: z.array(z.object({ name: z.string(), type: z.string() })),
  rows: z.array(z.array(z.union([z.string(), z.number(), z.boolean(), z.null()]))),
  truncated: z.boolean(),
});

function documentOf(text: string): z.infer<z.ZodObject<typeof DOCUMENT>> {
  if (text.length > MAX_RESULT_CHARACTERS) {
    return { json: null, text: text.slice(0, MAX_RESULT_CHARACTERS), truncated: true };
  }
  try {
    return { json: JSON.parse(text) as unknown, truncated: false };
  } catch {
    return { json: null, text, truncated: false };
  }
}

/** A statement of the session that is no part of the result: the settings of the profiler, the reads of the guard. */
function quietRun(session: SqlSession, options?: RunOptions) {
  return async (sql: string) => {
    let rows: Extract<SqlEvent, { kind: 'resultSet' }>['rows'] = [];
    for await (const event of session.run(sql, options)) {
      if (event.kind === 'error') throw new ToolError(session.mask(event.message));
      if (event.kind === 'resultSet') rows = event.rows;
    }
    return rows;
  };
}

/**
 * The error of DuckDB as the client may read it. While `aantje.mcp.maxRows` is 0 the client gets no value of the data,
 * and the text of most kinds of error quotes one (a conversion error names the string, `error()` gives its argument, a
 * file reader names the content it failed on). Only the kinds that EXPLAIN raises from the statement and the names of the
 * lake stay: the parser, the binder (the session cuts its message at the first line, which the statement's own text
 * fills) and the catalog. Every other kind is told by its name alone.
 */
function readable(env: ExecuteEnv, message: string): string {
  return readableError(env.sampleRows(), message);
}

/** `readable` for a value of `aantje.mcp.maxRows`: the error of a run in a SQL editor too (`editor_context`). */
export function readableError(allowedRows: number, message: string): string {
  if (allowedRows > 0) return message;
  const kind = /^(\w+(?: \w+)*) Error:/.exec(message)?.[1];
  if (kind === 'Parser' || kind === 'Binder' || kind === 'Catalog') return message;
  return `DuckDB raised an error${kind ? ` of the kind ${kind}` : ''}. Its text is not returned while aantje.mcp.maxRows is 0, because it can quote values of the data.`;
}

/** What a client reads after the error of a statement that made DuckDB invalidate the database of its session. */
const SESSION_ENDED = 'aantje ended the session of this connection; the next call opens a new one.';

/** What `runIn` does inside its transaction before the statement runs: it judges the statement and throws to refuse it. */
type Judge = (session: SqlSession, signal: AbortSignal) => Promise<void>;

/** The judgment of a connection that has no lake and so no view: the statement still runs in a transaction. */
const noJudge: Judge = () => Promise.resolve();

// The functions of the lake that may change it, once per session: the engine of a session does not change.
const maintenanceOf = new WeakMap<SqlSession, ReadonlySet<string>>();

/**
 * The text that the session runs for the statement, which is the text to judge: `$name{default}` as DuckDB reads it
 * (`$name` and blanks), with the functions that the session itself plans a script with (`planScript`); a `{{name}}`
 * has no value, because the tools give none, so the call fails as it does when the session runs it, before anything is
 * prepared.
 */
async function runnableText(tokenizer: SqlTokenizer, sql: string): Promise<string> {
  const placeholders = findPlaceholders(sql, textTokens(sql, await tokenizer.tokenize(sql)));
  const missing = placeholders.find(({ kind }) => kind === 'text');
  if (missing) throw new ToolError(`The placeholder {{${missing.name}}} has no value. No statement was run.`);
  return replacePlaceholders(sql, placeholders, withoutDefault).text;
}

/**
 * Reads the statement as DuckDB parses it, as the preview reads the SQL of a view, and follows the views and macros of the
 * lake that it reaches (`closureOf`): a statement or a view that calls a function that the tools refuse, whatever the
 * connection trusts, is refused. The session of the tools has no lock of the configuration, so a view over
 * `enable_profiling` would make a later statement write a file. Whether the statement reaches a view or a macro is the
 * answer. The reads are those of the session that runs the statement, all rows of them: a cut list of definitions would let
 * one pass unchecked.
 */
async function judge(
  tokenizer: SqlTokenizer,
  catalog: OpenCatalog,
  statement: CheckedStatement,
  session: SqlSession,
  signal: AbortSignal,
  withoutRows: boolean,
): Promise<boolean> {
  const read = quietRun(session, { signal, maxRows: Number.POSITIVE_INFINITY });
  const text = await runnableText(tokenizer, statement.sql);
  // A DuckDB database without DuckLake has no snapshot: its views and macros are DuckDB's own, read under the name of the
  // database (#512).
  const plain = catalog.profile.kind === 'plain';
  // The snapshot of the transaction comes with the tree, as a number: the reads of the closure then compare with a constant.
  const [tree, newest] =
    (
      await read(
        `SELECT json_serialize_sql(${quoteLiteral(text)}), ${plain ? 'current_database()' : transactionSnapshot()}`,
      )
    )[0] ?? [];
  let reads = 0;
  const rows = (sql: string) => (reads++, read(sql));
  const { bound, problem, files } = await closureOf(
    rows,
    plain ? '' : String(newest),
    { statement: typeof tree === 'string' ? tree : null },
    plain
      ? () => Promise.resolve(new Set<string>())
      : async () => {
          const known = maintenanceOf.get(session) ?? (await maintenanceFunctions(rows));
          maintenanceOf.set(session, known);
          return known;
        },
    plain ? { ...plainDefinitions(String(newest)), statementStaysInside: true } : LAKE_DEFINITIONS,
  );
  if (problem) {
    const { definition, reason } = problem;
    throw new ToolError(
      definition.kind === 'statement'
        ? `The statement is not run: ${reason}. open_sql hands a statement to the user, who can run it in the SQL editor.`
        : `The statement may bind the ${definition.kind} ${JSON.stringify(definition.name)} of "${catalog.profile.name}", which is not run: ${reason}. open_sql hands a statement to the user, who can run it in the SQL editor.`,
      'refused',
    );
  }
  // The plan of EXPLAIN names the columns of a file after its lines (`read_csv(f, skip = 3)`), which is a value of the data.
  if (withoutRows && files.size > 0) {
    throw new ToolError(
      `The statement is not run: it reads a file (${[...files].map((name) => JSON.stringify(name.slice(0, 80))).join(', ')}), and while aantje.mcp.maxRows is 0 the plan of a statement that reads a file would show lines of it. open_sql hands a statement to the user, who can run it in the SQL editor.`,
      'refused',
    );
  }
  // The last read of the check (`catalogKeepsSnapshot`): an expiry between the first read, where DuckLake loads the catalog
  // that the statement binds from, and the reads of the closure deletes rows that the statement still binds, and the check
  // then missed them.
  if (!plain && reads > 0 && !(await catalogKeepsSnapshot(read, String(newest)))) {
    throw new ToolError('The catalog changed while the statement was checked; nothing was run. Try again.');
  }
  return bound;
}

/**
 * The check of a statement that may bind views or macros: on a connection whose views are not trusted yet, a statement
 * that reaches one asks in VS Code first, as Select Top 1000 Rows does, after a refusal that can be told without the
 * answer. What decides is the judgment inside the transaction of the run (`Judge`), which is never older than the run:
 * it refuses what the preview refuses, and it refuses a statement that reaches a view or a macro when the connection is
 * not trusted and the user did not say yes in this call, whatever the question found before (a view can appear between
 * the question and the run). It does not ask again. The trust in the views of a connection is still asked once.
 */
async function guardViews(
  env: ExecuteEnv,
  catalog: OpenCatalog,
  statement: CheckedStatement,
  signal: AbortSignal,
): Promise<{ readonly judge: Judge }> {
  // A DuckDB database in memory holds only what the user made in this window: its views need no trust (#512).
  let allowed = env.trust.trusted(catalog.profile) || isInMemory(catalog.profile);
  const untrusted = (): ToolError =>
    new ToolError(
      `The statement may bind a view of "${catalog.profile.name}", and the user did not trust the views of this connection in VS Code. Without that trust aantje binds no view.`,
      'refused',
    );
  const guard: Judge = async (session, within) => {
    if (
      (await judge(env.tokenizer, catalog, statement, session, within, env.sampleRows() <= 0)) &&
      !allowed
    ) {
      throw untrusted();
    }
  };
  if (allowed) return { judge: guard };
  const bound = await env.sessions.use(catalog.profile, signal, (session) =>
    judge(env.tokenizer, catalog, statement, session, signal, env.sampleRows() <= 0),
  );
  if (!bound) return { judge: guard };
  try {
    await env.trust.confirm(catalog.profile);
  } catch (error) {
    throw isAantjeError(error) ? untrusted() : error;
  }
  allowed = true;
  return { judge: guard };
}

interface Run {
  readonly events: readonly SqlEvent[];
  readonly elapsedMs: number;
}

/**
 * Runs the text with the statements around it, as the SQL editor does, and puts the settings back after it. A session
 * that refuses that is closed. An error of DuckDB is the error of the tool; so is the timeout and a cancel.
 */
async function runIn(
  env: ExecuteEnv,
  catalog: SessionTarget,
  sql: string,
  options: {
    readonly around?: RunAround;
    readonly judge?: Judge;
    readonly maxRows?: number;
    readonly signal: AbortSignal;
  },
): Promise<Run> {
  const limit = env.timeoutMs();
  const timeout = AbortSignal.timeout(limit);
  const signal = AbortSignal.any([options.signal, timeout]);
  // The time limit counts from the call: a call that waits for the one before it can run out while it waits.
  const stopped = (): ToolError | undefined =>
    timeout.aborted
      ? new ToolError(
          `The statement ran longer than aantje.queryTimeoutSeconds (${Math.round(limit / 1000)} s) and was stopped.`,
        )
      : options.signal.aborted
        ? new ToolError('The call was cancelled; the statement was stopped.', 'cancelled')
        : undefined;
  try {
    return await env.sessions.use(catalog.profile, signal, async (session) => {
      // The error of DuckDB is the answer, and a client that sees a fatal one learns that the next call starts afresh.
      const ended = (message: string): ToolError =>
        new ToolError(session.invalidated ? `${message} ${SESSION_ENDED}` : message);
      const events = await eventsOf(env, catalog, session, sql, { ...options, signal }).catch(
        (error: unknown) => {
          throw session.invalidated && error instanceof ToolError ? ended(error.message) : error;
        },
      );
      const reason = stopped();
      if (reason) throw reason;
      const failure = events.events.find((event) => event.kind === 'error');
      if (failure) throw ended(readable(env, session.mask(failure.message)));
      return events;
    });
  } catch (error) {
    throw stopped() ?? error;
  }
}

/**
 * The events of the text and of the statements around it, in the transaction of the judgment when there is one; the
 * settings go back even after a failure or a cancel.
 */
async function eventsOf(
  env: ExecuteEnv,
  catalog: SessionTarget,
  session: SqlSession,
  sql: string,
  options: {
    readonly around?: RunAround;
    readonly judge?: Judge;
    readonly maxRows?: number;
    readonly signal: AbortSignal;
  },
): Promise<Run> {
  const { around, judge: check, signal } = options;
  const quiet = quietRun(session);
  const started = performance.now();
  const events: SqlEvent[] = [];
  let open = false;
  try {
    // The judgment and the statement are one transaction: the statement binds the views that the judgment read, also
    // when another process changes the catalog in between.
    if (check) {
      await quiet('BEGIN');
      open = true;
      await check(session, signal);
    }
    await around?.before(quiet);
    for await (const event of session.run(sql, { signal, maxRows: options.maxRows ?? EXPLAIN_ROWS })) {
      events.push(withMaskedRows(around?.event?.(event) ?? event, (text) => session.mask(text)));
    }
    events.push(...((await around?.report()) ?? []));
  } finally {
    if (session.invalidated) {
      // A database that DuckDB invalidated refuses the ROLLBACK and the settings alike; `McpSessions` drops the session.
      await around?.dispose();
    } else {
      // It ends before the settings go back: a failed statement leaves the transaction aborted.
      const ended =
        !open ||
        (await quiet('ROLLBACK').then(
          () => true,
          () => false,
        ));
      if (!ended) void env.sessions.close(catalog.profile.id);
      if (around) {
        const restored = await around.restore(quiet).catch(() => false);
        await around.dispose();
        if (!restored) void env.sessions.close(catalog.profile.id);
      }
    }
  }
  return { events, elapsedMs: Math.round(performance.now() - started) };
}

/** The value of the first row of the result, which EXPLAIN gives as `explain_key`, `explain_value`. */
function explainValue(events: readonly SqlEvent[]): string {
  const result = events.find((event) => event.kind === 'resultSet');
  const values = result?.rows.map((row) => row[1]).filter((value) => typeof value === 'string') ?? [];
  if (values.length === 0) throw new ToolError('DuckDB returned no plan.');
  return values.join('\n');
}

const tipsIn = (events: readonly SqlEvent[]): Tip[] =>
  events.flatMap((event) =>
    event.kind === 'tips' || event.kind === 'profile' ? [...(event.tips ?? [])] : [],
  );

/** EXPLAIN of one statement that reads: the plan, or the error that shows it does not bind. Runs nothing. */
export async function explain(env: ExecuteEnv, catalog: OpenCatalog, text: string, signal: AbortSignal) {
  refusePlainWithoutRows(env, catalog);
  const statement = await oneStatement(env.tokenizer, text);
  const guard = await guardViews(env, catalog, statement, signal);
  const { events, elapsedMs } = await runIn(env, catalog, `EXPLAIN (FORMAT JSON) ${statement.sql}`, {
    ...guard,
    signal,
  });
  return {
    connection: catalog.profile.name,
    statement: statement.sql,
    elapsedMs,
    plan: documentOf(explainValue(events)),
  };
}

/**
 * What a tool that runs a statement says on a DuckDB connection without DuckLake while `aantje.mcp.maxRows` is 0 (#512).
 * On a lake the session of the tools then refuses every file and URL but the lake's (`restrictFiles`, #458); the database
 * of such a connection is shared with the explorer and the editors, so that switch would hold for them as well.
 */
export function refusePlainWithoutRows(env: Pick<ExecuteEnv, 'sampleRows'>, catalog: SessionTarget): void {
  if (catalog.profile.kind === 'plain' && env.sampleRows() <= 0) {
    throw new ToolError(
      `aantje does not run statements on "${catalog.profile.name}" while the setting aantje.mcp.maxRows is 0: it is a DuckDB database without DuckLake, whose database the explorer and the SQL editors share, so the tools cannot keep its statements from the files of this machine. list_objects and describe_object work; open_sql hands a statement to the user.`,
      'refused',
    );
  }
}

/**
 * What profile and explain_analyze say while `aantje.mcp.maxRows` is 0. They run the statement, so the rows per operator,
 * the bytes read and whether it fails answer questions about the values of the data (`WHERE email LIKE 'a%'`), which
 * that setting keeps from the client.
 */
function refuseWithoutRows(env: ExecuteEnv): void {
  if (env.sampleRows() <= 0) {
    throw new ToolError(
      'aantje does not run this statement: the setting aantje.mcp.maxRows is 0, and the counts and errors of a statement that runs answer questions about the values of the data. explain gives the plan without running it.',
      'refused',
    );
  }
}

/** Analysis: EXPLAIN ANALYZE runs the statement to its end; the plan with time and rows per operator, and the tips. */
export async function explainAnalyze(
  env: ExecuteEnv,
  catalog: OpenCatalog,
  text: string,
  signal: AbortSignal,
) {
  refuseWithoutRows(env);
  const statement = await oneStatement(env.tokenizer, text);
  const guard = await guardViews(env, catalog, statement, signal);
  const around = analysis({ tips: env.tips(catalog.profile.id) });
  const { events, elapsedMs } = await runIn(env, catalog, `EXPLAIN (ANALYZE, FORMAT JSON) ${statement.sql}`, {
    ...guard,
    around,
    signal,
  });
  const plan = documentOf(explainValue(events));
  // DuckDB answers `DESCRIBE t`, `SHOW t` and `SHOW <setting>` while it binds them, so nothing runs that it could time:
  // its analyzed plan is `{"result": "error"}`, which no client should take for a plan.
  if (JSON.stringify(plan.json) === '{"result":"error"}') {
    throw new ToolError(
      'DuckDB answers this statement while it binds it, so there is no plan with timings to show. explain gives its plan; sample_rows its rows.',
    );
  }
  return {
    connection: catalog.profile.name,
    statement: statement.sql,
    elapsedMs,
    plan,
    tips: tipsIn(events),
  };
}

/** Statistics: the statement with DuckDB's profiler, its metrics and operators, and the tips. Returns no rows. */
export async function profile(env: ExecuteEnv, catalog: OpenCatalog, text: string, signal: AbortSignal) {
  refuseWithoutRows(env);
  const statement = await oneStatement(env.tokenizer, text);
  const guard = await guardViews(env, catalog, statement, signal);
  const around = profiler({ tips: env.tips(catalog.profile.id) });
  const { events, elapsedMs } = await runIn(env, catalog, statement.sql, {
    ...guard,
    around,
    maxRows: env.resultRows(),
    signal,
  });
  const result = events.find((event) => event.kind === 'resultSet');
  const written = events.find((event) => event.kind === 'profile');
  if (!written) throw new ToolError('DuckDB wrote no profile of the statement.');
  return {
    connection: catalog.profile.name,
    statement: statement.sql,
    elapsedMs,
    profile: documentOf(written.json),
    tips: tipsIn(events),
    rowsRead: result?.rows.length ?? 0,
    resultCut: result?.truncated ?? false,
  };
}

/** Where a statement runs: a lake with its catalog, or a connection of a module, which has no lake (#185). */
export type SessionTarget = OpenCatalog | { readonly profile: ModuleConnectionRef };

/** The first rows of a statement that reads, at most `aantje.mcp.maxRows`; refused while that is 0. */
export async function sampleRows(env: ExecuteEnv, catalog: OpenCatalog, text: string, signal: AbortSignal) {
  const limit = env.sampleRows();
  if (limit <= 0) {
    throw new ToolError('aantje returns no rows: the setting aantje.mcp.maxRows is 0.', 'refused');
  }
  return readRows(env, catalog, text, limit, signal);
}

/**
 * The first rows (at most `maxRows`) of one statement that reads, with the checks of every tool that runs a statement: one
 * statement, only a read, the trust in views, the time limit. The tools of a module use it for the statements they build
 * with text of a client in them.
 */
export async function readRows(
  env: ExecuteEnv,
  catalog: SessionTarget,
  text: string,
  maxRows: number,
  signal: AbortSignal,
) {
  refusePlainWithoutRows(env, catalog);
  const statement = await oneStatement(env.tokenizer, text);
  // Only a lake has views whose trust is asked for; a statement of a module connection still runs in a transaction that ends
  // with a rollback, so that what the text of the client makes in the session (the tables of `store_rejects`) goes with it.
  const guard = 'reader' in catalog ? await guardViews(env, catalog, statement, signal) : { judge: noJudge };
  return shaped(
    catalog,
    statement.sql,
    await runIn(env, catalog, statement.sql, { ...guard, maxRows, signal }),
  );
}

/**
 * The rows of a statement that aantje wrote itself and that holds no text of a client, such as the statements that read the
 * metadata of a module's tables: it runs under the time limit and the row limit, but is neither judged on its tokens nor
 * wrapped as a `DESCRIBE`, `SUMMARIZE` or `SHOW` of a client is (`oneStatement`): it runs as it is written, and its `SHOW`
 * of a module is no relation of DuckDB.
 */
export async function readOwnRows(
  env: ExecuteEnv,
  catalog: SessionTarget,
  sql: string,
  maxRows: number,
  signal: AbortSignal,
) {
  return shaped(catalog, sql, await runIn(env, catalog, sql, { maxRows, signal }));
}

function shaped(catalog: SessionTarget, sql: string, { events, elapsedMs }: Run) {
  const result = events.find((event) => event.kind === 'resultSet');
  const rows = [...(result?.rows ?? [])];
  let truncated = result?.truncated ?? false;
  // Rows beyond the size of a result are left out from the end.
  while (rows.length > 0 && JSON.stringify(rows).length > MAX_RESULT_CHARACTERS) {
    rows.splice(Math.floor(rows.length / 2));
    truncated = true;
  }
  return {
    connection: catalog.profile.name,
    statement: sql,
    elapsedMs,
    columns: (result?.columns ?? []).map(({ name, type }) => ({ name, type })),
    rows,
    truncated,
  };
}
