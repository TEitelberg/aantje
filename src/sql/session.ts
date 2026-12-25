import { foldIdentifier, quoteLiteral } from '../catalog/ddl';
import type { Tip } from '../tips/model';
import { stat } from 'node:fs/promises';
import type * as Duckdb from '@duckdb/node-api';
import { dataPathQuery, setupStatements, USE_LAKE } from '../data/attach';
import type { AttachedLake } from '../data/attach';
import { MISSING_LOCAL_FILE, MISSING_OBJECT, secretsOf } from '../data/errors';
import type { Phase } from '../data/errors';
import { kindOf, toGridValue } from '../data/grid-values';
import { closeAll, openLakeSession } from '../data/open-lake';
import { startRenewal, tokenRenewals } from '../data/renewal';
import { DEFAULT_MAX_ROWS } from '../data/settings';
import type { DataAccess, GridColumn, GridValue } from '../data/types';
import { appendRows } from '../duckdb/append';
import type { AppendValue } from '../duckdb/append';
import { interruptRepeatedly, loadEngine } from '../duckdb/engine';
import type { Engine } from '../duckdb/engine';
import { extensionFailure, firstLine, scrubbed } from '../duckdb/messages';
import { AantjeError, messageOf } from '../errors';
import { maskSecrets } from '../secrets';
import { storageContextOf } from '../storage/diagnose';
import { translateSqlError } from './errors';
import { INVALIDATED_SESSION, invalidatedBy, refusal } from './invalidated';
import type { ModuleRefusal, SessionMode, SqlErrorContext } from './errors';
import {
  commits,
  commitsChange,
  controlsTransaction,
  inTransactionOf,
  setCommitMessageCall,
  takesMessage,
} from './commit-message';
import type { CommitMessage } from './commit-message';
import type { RunParameters } from './parameters';
import { serializeSql } from './parser-engine';
import { caretRange, withoutBom } from './script';
import type { Range, ScriptStatement } from './script';
import { bindValues, optionalFields, planScript, quackRunnable, SplitFailure } from './session-plan';
import type { Planned, Runnable } from './session-plan';
import { unfilteredWrite } from './statement-kind';
import type { UnfilteredWrite } from './statement-kind';
import { syntaxErrorsOf } from './syntax';
import { useLake } from './use-lake';
import type { Diagnostic } from './syntax';

export type { SessionMode } from './errors';

export type TransactionState = 'none' | 'open' | 'aborted';

export interface SqlSessionOptions {
  readonly access: DataAccess;
  readonly mode: SessionMode;
  /** Most rows a result keeps, default 10 000. */
  readonly maxRows?: number;
  /** Cancels opening the session (the first open downloads the extensions). */
  readonly signal?: AbortSignal;
  /**
   * Further lakes the session attaches read-only, under their aliases and with secrets of their own (Script as Update of
   * Data Compare reads the source through one). Their tokens are not renewed.
   */
  readonly also?: readonly AttachedLake[];
  /** Further secrets that the session masks, such as the key that an add-on hands over (`editor-session.ts`). */
  readonly secrets?: readonly string[];
  /** The catalogs that optional modules attach to the session (`SessionAddOn`), by the alias they use in SQL (#175). */
  readonly moduleCatalogs?: readonly string[];
  /** How a module words a refusal of the storage that comes from its data (`SessionAddOn.refusal`). */
  readonly moduleRefusal?: ModuleRefusal | undefined;
}

export interface RunOptions {
  readonly signal?: AbortSignal;
  readonly maxRows?: number;
  /** Most cells all result sets of the script may hold, unlimited by default; the set that overflows is cut and `truncated`. */
  readonly maxCells?: number;
  /**
   * The values of the placeholders (`parameters.ts`): each `{{name}}` is replaced by its SQL text before the script is
   * split, each `$name` is bound to the prepared statement (on a Quack catalog set as a variable, see `run`).
   */
  readonly parameters?: RunParameters;
  /**
   * Asked before an UPDATE or DELETE without WHERE, a TRUNCATE or a DROP (`unfilteredWrite`) runs; `ran` statements of
   * the script ran before it. `look` runs a query in this session, so inside its transaction, and gives its rows, or
   * undefined when it fails or takes longer than a few seconds. False cancels the run there.
   */
  readonly confirmUnfiltered?: (
    write: UnfilteredWrite & { readonly ran: number },
    look: (sql: string) => Promise<readonly (readonly unknown[])[] | undefined>,
  ) => Promise<boolean>;
  /**
   * Asked once before the first statement when the run commits a change (`commitsChange`): the message of its
   * snapshots, null for none, undefined to cancel the run. With a message each statement that may change the catalog
   * outside a transaction runs as `BEGIN; CALL lake.set_commit_message(...); <statement>; COMMIT`, so that the number
   * of snapshots stays the same, and the call goes right before the COMMIT of an open transaction that changed something.
   */
  readonly commitMessage?: () => Promise<CommitMessage | null | undefined>;
}

/** Positions are UTF-16 offsets into the script passed to `run`. */
export type SqlEvent =
  | {
      readonly kind: 'start';
      readonly index: number;
      /** The first word in upper case, e.g. `SELECT`, `WITH`, `INSERT`. */
      readonly statementType: string;
      readonly sql: string;
      readonly offset: number;
      /** The statement may change the catalog, judged by its tokens (`statement-kind.ts`). */
      readonly changesCatalog: boolean;
      /** The statement changes a catalog that an optional module attached, and not the lake (#175). */
      readonly changesModule?: boolean;
      /** The names of the parameters (`$name`, `{{name}}`) that the statement uses; `sql` keeps the placeholders. */
      readonly parameters?: readonly string[];
      /**
       * The statement is a query in which nothing writes, judged as for Analysis: the results may run it again, for the
       * summary of its columns or Aggregate in DuckDB.
       */
      readonly readsOnly?: boolean;
      /** The folded names of the functions that the statement calls, which offer the buttons of the modules (`calledFunctions`). */
      readonly calls?: readonly string[];
    }
  | {
      readonly kind: 'resultSet';
      readonly index: number;
      readonly columns: readonly GridColumn[];
      readonly rows: readonly (readonly GridValue[])[];
      /** The result has more rows than `maxRows`; the rest was not read. */
      readonly truncated: boolean;
      readonly elapsedMs: number;
    }
  | {
      readonly kind: 'message';
      readonly index: number;
      readonly text: string;
      readonly rowsAffected?: number;
      readonly elapsedMs: number;
    }
  | { readonly kind: 'error'; readonly index: number; readonly message: string; readonly position?: Range }
  /**
   * The profile of Statistics as DuckDB's profiler wrote it (JSON), with its performance tips; the results show it as a
   * table, the tips, a chart and text.
   */
  | {
      readonly kind: 'profile';
      readonly index: number;
      readonly json: string;
      readonly tips?: readonly Tip[];
    }
  /** The performance tips of Analysis, after the plan of the statement; the results add their tab at the end. */
  | { readonly kind: 'tips'; readonly index: number; readonly tips: readonly Tip[] };

/**
 * A long-lived DuckDB with the DuckLake attached; one session per editor. It runs any SQL its credentials allow;
 * the only guard is `mode: 'read-only'`, which attaches the lake `READ_ONLY` (a Quack catalog has no such mode: the
 * server decides what its token may do).
 * A writable session on a DuckDB-file catalog locks the file: the Explorer and other sessions fail until `close()`.
 */
export interface SqlSession {
  readonly mode: SessionMode;
  /** Follows the statements; after a failure inside a transaction it asks the engine. */
  readonly inTransaction: TransactionState;
  /**
   * DuckDB invalidated the database of the session after a fatal error (an INTERNAL or FATAL error): it refuses every
   * statement from then on, whatever the statement, so the session runs nothing more and is only to be closed. Ordinary
   * errors, also those inside a transaction, leave it false.
   */
  readonly invalidated: boolean;
  /**
   * Runs the statements in order and reports each as `start`, then `resultSet` or `message`; an `error` stops the script.
   * A script that does not parse runs nothing. A `run` while another is active, or on a closed session, throws.
   * The events name the statements and positions of the script as written, also where `parameters` replaced text.
   */
  run(script: string, options?: RunOptions): AsyncIterable<SqlEvent>;
  /**
   * Appends rows to a temporary table of the session (`CREATE TEMP TABLE`) with DuckDB's appender, without SQL text, so
   * that many numbers cost no parsing (#204). Only a temporary table: the lake is written by statements, with their
   * commit message. Throws while a script runs, and on a closed session.
   */
  appendTemporary(table: string, rows: readonly (readonly AppendValue[])[]): Promise<void>;
  /** Interrupts the active statement and skips the rest; does nothing when idle. */
  cancel(): void;
  /**
   * Lets DuckDB refuse every file and URL but the data path of the lake, the temporary directory of the session, the
   * directory of the extensions and `directories` (`enable_external_access = false` with `allowed_directories`): whatever
   * the SQL names, the engine
   * answers with a permission error. The setting cannot be switched back. The extensions and the add-ons must be loaded
   * before it, as nothing can be loaded after it.
   */
  restrictFiles(directories?: readonly string[]): Promise<void>;
  /** Rolls back an open transaction, then closes the connections and the instance. */
  close(): Promise<void>;
  /** The text with the secrets of the connection masked, as in the session's own messages. */
  mask(text: string): string;
}

interface Limits {
  readonly maxRows: number;
  readonly maxCells: number;
  readonly parameters: RunParameters | undefined;
  /** The commit message of the run's snapshots, once it is known. */
  readonly commit?: CommitMessage | null;
}

/** What a run of `execute` reads besides the script. */
type RunPlan = Limits & Pick<RunOptions, 'confirmUnfiltered' | 'commitMessage'>;

// How long a query of the question before an UPDATE, DELETE, TRUNCATE or DROP may take before the question goes without.
const COUNT_WAIT_MS = 3000;

const BUSY = 'Another script is still running in this session. Wait for it or cancel it.';
const STARTS_TRANSACTION = new Set(['BEGIN', 'START']);
const ENDS_TRANSACTION = new Set(['COMMIT', 'END', 'ROLLBACK', 'ABORT']);

/**
 * Opens the in-memory DuckDB, loads the extensions, attaches the lake and applies the session settings.
 * `access.timeoutMs` bounds the attach, not statements; `access.snapshot` is ignored: use `AT (VERSION => n)`.
 */
export async function openSqlSession(options: SqlSessionOptions): Promise<SqlSession> {
  const { access, mode, signal } = options;
  const { profile } = access;
  // A writable ATTACH of a missing file would create a new, empty catalog there.
  if ((profile.kind === 'sqlite' || profile.kind === 'duckdb') && !(await exists(profile.path))) {
    throw new AantjeError(
      'FILE_NOT_FOUND',
      `The catalog file "${profile.path}" does not exist. aantje does not create catalogs.`,
    );
  }
  const engine = await loadEngine();
  const also = options.also ?? [];
  const lakes = [access, ...also.map((lake) => lake.access)];
  const secrets = [...lakes.flatMap(secretsOf), ...(options.secrets ?? [])];
  return openLakeSession({
    engine,
    access,
    signal,
    setup: setupStatements(access, { readOnly: mode === 'read-only' }, undefined, undefined, also),
    run: (connection, sql) => (sql === USE_LAKE ? useLake(connection) : connection.run(sql)),
    cancelledText: 'Opening the SQL session was cancelled.',
    activity: 'Opening the DuckLake',
    // An immediate reconnect must not fail with "being used by another process".
    lockingFile: profile.kind === 'duckdb',
    use: ({ instance, connection, parser, temporary }) =>
      new LiveSession({
        engine,
        access,
        mode,
        maxRows: options.maxRows ?? DEFAULT_MAX_ROWS,
        instance,
        connection,
        parser,
        temporary,
        secrets,
        moduleCatalogs: options.moduleCatalogs ?? [],
        moduleRefusal: options.moduleRefusal,
      }),
    fail: (cause, phase) => openError(cause, phase, access, mode, secrets),
  });
}

function exists(path: string): Promise<boolean> {
  return stat(path).then(
    () => true,
    () => false,
  );
}

function openError(
  cause: unknown,
  phase: Phase,
  access: DataAccess,
  mode: SessionMode,
  secrets: readonly string[],
): AantjeError {
  const { text: raw, line } = scrubbed(cause, secrets);
  const safeCause = new Error(line);
  if (phase === 'extension') {
    return extensionFailure('A DuckDB extension that aantje needs for the SQL editor', line);
  }
  const { code, message } = translateSqlError(raw, {
    mode,
    kind: access.profile.kind,
    storage: storageContextOf(access.storage),
  });
  // A rule has a code of its own; for the rest, the attach failed.
  return new AantjeError(
    code === 'QUERY_FAILED' ? 'CONNECTION_FAILED' : code,
    `Cannot open the SQL session: ${message}`,
    {
      cause: safeCause,
    },
  );
}

export interface LiveSessionOptions {
  readonly engine: Engine;
  /** The lake of the session; absent for a session of a module connection, which has none (#185). */
  readonly access?: DataAccess;
  readonly mode: SessionMode;
  readonly maxRows: number;
  /** The session's own instance and its temporary files, closed and removed with it; absent on a shared database. */
  readonly instance?: Duckdb.DuckDBInstance;
  readonly connection: Duckdb.DuckDBConnection;
  /** A second connection that parses while `connection` runs a statement. */
  readonly parser: Duckdb.DuckDBConnection;
  readonly temporary?: { readonly temp_directory: string };
  /** The shared DuckDB of a `plain` connection whose connections the session has (#512): they go back when it closes. */
  readonly shared?: SharedDatabase;
  /** Every secret of the lakes of the session, masked in what it reports. */
  readonly secrets: readonly string[];
  readonly moduleCatalogs: readonly string[];
  readonly moduleRefusal?: ModuleRefusal | undefined;
  /** Where the keys of a session without a lake are changed, for a refusal of its store (#399). */
  readonly refusedText?: string | undefined;
}

/** The shared database of a session of a `plain` connection (#512). */
export interface SharedDatabase {
  /**
   * Called once the session closed its connections, and awaited by its close; `invalidated`: DuckDB invalidated the
   * database, which must close.
   */
  release(invalidated: boolean): Promise<void> | void;
}

/** The session over an open engine; `openSqlSession`, `openModuleSession` and `openPlainSession` make one. */
export class LiveSession implements SqlSession {
  inTransaction: TransactionState = 'none';
  invalidated = false;
  private scriptActive = false;
  // The running statement plus its transaction check; never rejects.
  private executing: Promise<unknown> = Promise.resolve();
  private cancelRequested = false;
  private statementRunning = false;
  private stopInterrupt: (() => void) | undefined;
  // The query of `lookUp` that runs on after its wait, inside a transaction; the next statement waits for it.
  private counting: Promise<unknown> | undefined;
  // A statement that may change the catalog ran in the open transaction.
  private transactionChanged = false;
  private closing: Promise<void> | undefined;
  private azureRefresh: NodeJS.Timeout | undefined;
  private readonly context: SqlErrorContext;
  private readonly secrets: string[];
  private readonly moduleCatalogs: ReadonlySet<string>;
  /** Whether a lake is attached: without one no run asks for a commit message, there is nowhere to write it. */
  private readonly lake: boolean;
  readonly mode: SessionMode;
  private readonly engine: Engine;
  private readonly maxRows: number;
  private readonly instance: Duckdb.DuckDBInstance | undefined;
  private readonly connection: Duckdb.DuckDBConnection;
  private readonly parser: Duckdb.DuckDBConnection;
  private readonly temporary: { readonly temp_directory: string } | undefined;
  private readonly shared: SharedDatabase | undefined;

  constructor(options: LiveSessionOptions) {
    ({
      engine: this.engine,
      mode: this.mode,
      maxRows: this.maxRows,
      instance: this.instance,
      connection: this.connection,
      parser: this.parser,
      temporary: this.temporary,
      shared: this.shared,
    } = options);
    const { access } = options;
    this.lake = access !== undefined;
    const { mode, moduleRefusal, refusedText } = options;
    this.context = access
      ? { mode, kind: access.profile.kind, storage: storageContextOf(access.storage), moduleRefusal }
      : { mode, moduleRefusal, refusedText, ...(this.shared ? { kind: 'plain' as const } : {}) };
    this.secrets = [...options.secrets];
    this.moduleCatalogs = new Set(options.moduleCatalogs.map((name) => foldIdentifier(name)));
    if (access) this.keepAzureTokenFresh(access);
  }

  async *run(script: string, options: RunOptions = {}): AsyncGenerator<SqlEvent> {
    this.claim();
    this.cancelRequested = false;
    const abort = (): void => this.cancel();
    options.signal?.addEventListener('abort', abort, { once: true });
    try {
      if (options.signal?.aborted) abort();
      yield* this.execute(withoutBom(script), {
        maxRows: options.maxRows ?? this.maxRows,
        maxCells: options.maxCells ?? Number.POSITIVE_INFINITY,
        parameters: options.parameters,
        confirmUnfiltered: options.confirmUnfiltered,
        commitMessage: options.commitMessage,
      });
    } finally {
      options.signal?.removeEventListener('abort', abort);
      this.stopInterrupt?.();
      this.stopInterrupt = undefined;
      this.scriptActive = false;
    }
  }

  async appendTemporary(table: string, rows: readonly (readonly AppendValue[])[]): Promise<void> {
    this.claim();
    try {
      await appendRows(this.engine, this.connection, { catalog: 'temp', schema: 'main', table }, rows);
    } catch (cause) {
      this.invalidated = await invalidatedBy(this.connection, this.scrubbed(cause));
      throw new AantjeError('QUERY_FAILED', this.scrubbed(cause), { cause });
    } finally {
      this.scriptActive = false;
    }
  }

  async restrictFiles(directories: readonly string[] = []): Promise<void> {
    // The settings belong to the instance: on a shared one they would restrict the explorer and every editor as well.
    if (this.shared) {
      throw new AantjeError(
        'QUERY_FAILED',
        'The files of a DuckDB database without DuckLake cannot be restricted for one session: its explorer and editors share it.',
      );
    }
    this.claim();
    try {
      let dataPath: unknown;
      if (this.lake) {
        try {
          dataPath = (await this.connection.runAndReadAll(dataPathQuery())).getRowsJson()[0]?.[0];
        } catch {
          // A lake that does not say its data path gets none: its data files then refuse, which is the safe answer.
        }
      }
      // The directory of the extensions stays readable: `duckdb_extensions()` lists it, and the checks of the tools ask for
      // the version of the DuckLake extension. Nothing can be loaded from it once the files are restricted.
      let extensions: unknown;
      try {
        extensions = (
          await this.connection.runAndReadAll("SELECT current_setting('extension_directory')")
        ).getRowsJson()[0]?.[0];
      } catch {
        // No such setting: nothing to allow.
      }
      const allowed = [dataPath, this.temporary?.temp_directory, extensions, ...directories]
        .filter((path): path is string => typeof path === 'string' && path !== '')
        .map((path) => path.replaceAll('\\', '/'));
      await this.connection.run(`SET allowed_directories = [${allowed.map(quoteLiteral).join(', ')}]`);
      await this.connection.run('SET enable_external_access = false');
    } catch (cause) {
      this.invalidated = await invalidatedBy(this.connection, this.scrubbed(cause));
      throw new AantjeError('QUERY_FAILED', this.scrubbed(cause), { cause });
    } finally {
      this.scriptActive = false;
    }
  }

  // One script or append at a time, and none on a closed session.
  private claim(): void {
    if (this.closing) throw new AantjeError('QUERY_FAILED', 'The SQL session is closed.');
    if (this.invalidated) throw new AantjeError('QUERY_FAILED', INVALIDATED_SESSION);
    if (this.scriptActive) throw new AantjeError('QUERY_FAILED', BUSY);
    this.scriptActive = true;
  }

  cancel(): void {
    if (!this.scriptActive) return;
    this.cancelRequested = true;
    if (this.statementRunning) this.stopInterrupt ??= interruptRepeatedly(this.connection);
  }

  close(): Promise<void> {
    this.closing ??= this.shutDown();
    return this.closing;
  }

  mask(text: string): string {
    return maskSecrets(text, this.secrets);
  }

  // The azure extension never renews an access token, so the secret is replaced from time to time; so is the PostgreSQL
  // secret of an Entra login. The second connection does it, because the first may be running a statement; secrets
  // belong to the instance, not to a connection.
  private keepAzureTokenFresh(access: DataAccess): void {
    const renewals = tokenRenewals(access, this.secrets, (sql) => this.parser.run(sql));
    if (renewals.length === 0) return;
    this.azureRefresh = startRenewal(renewals, (error) => {
      access.log?.warn(`A token of the SQL session could not be renewed: ${this.scrubbed(error)}`);
    });
  }

  private async shutDown(): Promise<void> {
    clearInterval(this.azureRefresh);
    this.cancel();
    await this.executing;
    try {
      if (this.inTransaction !== 'none') {
        await this.connection.run('ROLLBACK');
      }
    } catch {
      // The engine drops an open transaction when its connection closes.
    } finally {
      this.inTransaction = 'none';
      try {
        closeAll([this.parser, this.connection, this.instance], this.temporary);
      } finally {
        await this.shared?.release(this.invalidated);
      }
    }
  }

  private async *execute(script: string, plan: RunPlan): AsyncGenerator<SqlEvent> {
    const { maxRows, parameters, confirmUnfiltered } = plan;
    let cellsLeft = plan.maxCells;
    let statements: Planned[];
    try {
      statements = await planScript(this.parser, script, parameters, this.moduleCatalogs);
    } catch (cause) {
      // The planning of every script fails on a database that DuckDB invalidated, also when no statement of the session did it.
      this.invalidated = await invalidatedBy(this.connection, this.scrubbed(cause));
      yield await this.splitFailure(script, cause);
      return;
    }
    if (statements.length === 0) {
      yield {
        kind: 'message',
        index: 0,
        text: 'There is nothing to run: the script is empty or has only comments.',
        elapsedMs: 0,
      };
      return;
    }
    const commit = await this.commitOf(statements, plan.commitMessage);
    for (const [index, statement] of statements.entries()) {
      const rest = statements.length - index - 1;
      yield {
        kind: 'start',
        index,
        statementType: statement.keyword,
        sql: statement.sql,
        offset: statement.offset,
        changesCatalog: statement.changesCatalog,
        ...optionalFields(statement),
        readsOnly: statement.readsOnly,
      };
      if (this.cancelRequested || !(await this.confirmed(statement, index, confirmUnfiltered))) {
        yield { kind: 'error', index, message: withRest('The run was cancelled.', rest + 1) };
        return;
      }
      const step = this.step(statement, index, { maxRows, maxCells: cellsLeft, parameters, commit }, rest);
      this.executing = step;
      const { event, failed } = await step;
      if (event.kind === 'resultSet') cellsLeft -= event.rows.length * event.columns.length;
      yield event;
      if (failed) return;
    }
  }

  // The commit message of the run, asked for once when the run commits a change; a cancel ends the run. A run that was
  // cancelled already (while the session opened) asks nothing.
  private async commitOf(
    statements: readonly Planned[],
    ask: RunOptions['commitMessage'],
  ): Promise<CommitMessage | null> {
    const start = { inTransaction: this.inTransaction, changed: this.transactionChanged };
    if (!ask || !this.lake || this.cancelRequested || !commitsChange(statements, start)) return null;
    const answer = await ask();
    if (answer === undefined) this.cancelRequested = true;
    return answer ?? null;
  }

  // A statement that hits every row or drops an object runs only when `confirm` says so; it waits for a query that ran on.
  private async confirmed(
    statement: Planned,
    index: number,
    confirm: RunOptions['confirmUnfiltered'],
  ): Promise<boolean> {
    const write = confirm && unfilteredWrite(statement.tokens);
    if (!write) return true;
    const go = await confirm({ ...write, ran: index }, (sql) => this.lookUp(sql));
    await this.counting;
    this.counting = undefined;
    return go && !this.cancelRequested;
  }

  /**
   * The rows of a query of the question, run on the connection of the statements, so inside their transaction; undefined
   * when it fails or takes longer than `COUNT_WAIT_MS`. Outside a transaction it is interrupted then; inside one an
   * interrupt would abort the transaction, so it runs on, also after a Cancel, and the statement waits for it.
   */
  private async lookUp(sql: string): Promise<unknown[][] | undefined> {
    this.statementRunning = this.inTransaction === 'none';
    const counting = this.connection
      .runAndReadAll(sql)
      .then(
        (reader) => reader.getRowsJson(),
        () => undefined,
      )
      .finally(() => {
        this.statementRunning = false;
        this.stopInterrupt?.();
        this.stopInterrupt = undefined;
      });
    this.executing = this.counting = counting;
    let timer: NodeJS.Timeout | undefined;
    const late = new Promise<'late'>((resolve) => (timer = setTimeout(() => resolve('late'), COUNT_WAIT_MS)));
    const counted = await Promise.race([counting, late]).finally(() => clearTimeout(timer));
    if (counted !== 'late') return counted;
    if (this.inTransaction === 'none') this.stopInterrupt ??= interruptRepeatedly(this.connection);
    return undefined;
  }

  private async step(
    statement: Planned,
    index: number,
    limits: Limits,
    rest: number,
  ): Promise<{ event: SqlEvent; failed: boolean }> {
    let event: SqlEvent;
    let failed = false;
    let error = '';
    let runnable: Runnable = statement;
    const { keyword } = statement;
    const message = takesMessage(statement);
    const call = limits.commit ? setCommitMessageCall(limits.commit) : undefined;
    // A statement that commits itself runs in a transaction of its own, which gets the message.
    const own =
      call !== undefined && message && this.inTransaction === 'none' && !controlsTransaction(keyword);
    // The COMMIT of a transaction that changed something: the message goes right before it.
    const before =
      call !== undefined && commits(keyword) && this.inTransaction === 'open' && this.transactionChanged;
    let started = false;
    this.statementRunning = true;
    try {
      const work = async (): Promise<SqlEvent> => {
        if (before && call) await this.connection.run(call);
        started = true;
        const begun = performance.now();
        const values = limits.parameters?.values;
        if (this.context.kind === 'quack') {
          runnable = await quackRunnable(statement, values, (sql) => this.connection.run(sql));
        }
        return this.runStatement(runnable, index, limits, begun);
      };
      const run = (sql: string): Promise<unknown> => this.connection.run(sql);
      event = own && call ? await inTransactionOf(call, run, work) : await work();
    } catch (cause) {
      failed = true;
      error = this.scrubbed(cause);
      event = await this.failure(cause, statement, runnable, index, rest);
    } finally {
      // Nothing may interrupt the transaction probe below.
      this.statementRunning = false;
      this.stopInterrupt?.();
      this.stopInterrupt = undefined;
    }
    if (!failed && message && this.inTransaction === 'open') this.transactionChanged = true;
    // DuckDB turns the COMMIT of an aborted transaction into a rollback and reports no error.
    if (!failed && commits(keyword) && this.inTransaction === 'aborted' && event.kind === 'message') {
      event = { ...event, text: 'The transaction was rolled back because an earlier statement failed.' };
    }
    // A COMMIT whose message could not be set did not run: the transaction is still there.
    await this.trackTransaction(started ? keyword : '', failed, error);
    return { event, failed };
  }

  // A script that does not split runs nothing; the position of its syntax error is a bonus.
  private async splitFailure(script: string, cause: unknown): Promise<SqlEvent> {
    const failure = cause instanceof SplitFailure ? cause : undefined;
    const [diagnostic] = await syntaxErrors(this.parser, failure?.text ?? script).catch(() => []);
    const back = failure?.toOriginal ?? ((offset: number) => offset);
    const message = firstLine(this.scrubbed(failure?.cause ?? cause)).replace(
      /^Failed to extract statements: /,
      '',
    );
    const start = diagnostic && back(diagnostic.offset);
    return {
      kind: 'error',
      index: 0,
      message: `${sentence(message)} No statement was run.`,
      ...(diagnostic && start !== undefined
        ? { position: { offset: start, length: back(diagnostic.offset + diagnostic.length, true) - start } }
        : {}),
    };
  }

  private async runStatement(
    statement: Runnable,
    index: number,
    { maxRows, maxCells, parameters }: Limits,
    started: number,
  ): Promise<SqlEvent> {
    const prepared = await this.connection.prepare(statement.text);
    try {
      if (this.context.kind !== 'quack') bindValues(prepared, parameters?.values, this.engine);
      const result = await prepared.stream();
      try {
        if (result.returnType === this.engine.ResultReturnType.CHANGED_ROWS) {
          const rowsAffected = Number(result.rowsChanged);
          return {
            kind: 'message',
            index,
            text: `${rowsAffected} ${rowsAffected === 1 ? 'row' : 'rows'} affected.`,
            rowsAffected,
            elapsedMs: since(started),
          };
        }
        if (result.returnType !== this.engine.ResultReturnType.QUERY_RESULT) {
          return {
            kind: 'message',
            index,
            text: 'Commands completed successfully.',
            elapsedMs: since(started),
          };
        }
        const types = result.columnTypes();
        const columns = result.columnNames().map((name, position): GridColumn => {
          const type = types[position]?.toString() ?? '';
          return { name, type, kind: kindOf(type) };
        });
        const limit = Math.min(maxRows, Math.floor(maxCells / Math.max(columns.length, 1)));
        const rows: GridValue[][] = [];
        for await (const chunk of result.yieldRowsJson()) {
          rows.push(...chunk.map((row) => row.map(toGridValue)));
          if (rows.length > limit) break;
        }
        const truncated = rows.length > limit;
        rows.length = Math.min(rows.length, limit);
        return { kind: 'resultSet', index, columns, rows, truncated, elapsedMs: since(started) };
      } finally {
        result.closeSync();
      }
    } finally {
      prepared.destroySync();
    }
  }

  private async failure(
    cause: unknown,
    statement: ScriptStatement,
    ran: Runnable,
    index: number,
    rest: number,
  ): Promise<SqlEvent> {
    const raw = this.scrubbed(cause);
    if (this.cancelRequested || /^INTERRUPT Error/.test(raw)) {
      return { kind: 'error', index, message: withRest('The statement was cancelled.', rest) };
    }
    const range = caretRange(raw, ran.text);
    const start = range && ran.back(range.offset);
    return {
      kind: 'error',
      index,
      message: withRest(translateSqlError(raw, await this.contextFor(raw)).message, rest),
      ...(range && start !== undefined
        ? {
            position: {
              offset: statement.offset + start,
              length: ran.back(range.offset + range.length, true) - start,
            },
          }
        : {}),
    };
  }

  // The data path is queried only for a missing file; inside a failed transaction the query fails and the text says less.
  private async contextFor(raw: string): Promise<SqlErrorContext> {
    if (!this.lake || (!MISSING_OBJECT.test(raw) && !MISSING_LOCAL_FILE.test(raw))) {
      return this.context;
    }
    try {
      const path = (await this.connection.runAndReadAll(dataPathQuery())).getRowsJson()[0]?.[0];
      return typeof path === 'string'
        ? { ...this.context, dataPath: maskSecrets(path, this.secrets) }
        : this.context;
    } catch {
      return this.context;
    }
  }

  private scrubbed(cause: unknown): string {
    return this.mask(messageOf(cause));
  }

  // A failed COMMIT or ROLLBACK also leaves no transaction. A failure inside an open one may have aborted it;
  // only the engine knows, and it then refuses every statement. The `error` of a failure may say that the database is gone.
  private async trackTransaction(keyword: string, failed: boolean, error: string): Promise<void> {
    this.invalidated = await invalidatedBy(this.connection, error);
    // A dead database keeps the transaction state the session had: the editor tells the user what was lost with it.
    if (this.invalidated) return;
    if (ENDS_TRANSACTION.has(keyword)) {
      this.inTransaction = 'none';
      this.transactionChanged = false;
    } else if (!failed && STARTS_TRANSACTION.has(keyword)) {
      this.inTransaction = 'open';
      this.transactionChanged = false;
    } else if (failed && this.inTransaction === 'open') {
      if (/Current transaction is aborted/.test((await refusal(this.connection))?.text ?? '')) {
        this.inTransaction = 'aborted';
      }
    }
  }
}

/** The syntax errors of a text; `json_serialize_sql` only parses and reports positions as UTF-8 byte offsets. */
async function syntaxErrors(parser: Duckdb.DuckDBConnection, original: string): Promise<Diagnostic[]> {
  const text = withoutBom(original);
  return syntaxErrorsOf(await serializeSql(parser, text), text);
}

function withRest(message: string, rest: number): string {
  if (rest === 0) return message;
  return `${sentence(message)} ${rest === 1 ? 'The remaining statement was' : `The remaining ${rest} statements were`} not run.`;
}

function sentence(message: string): string {
  return /[.!?]$/.test(message) ? message : `${message}.`;
}

function since(started: number): number {
  return Math.round(performance.now() - started);
}
