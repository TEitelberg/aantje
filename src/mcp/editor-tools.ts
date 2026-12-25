// The tools that work with the SQL editors of aantje: editor_context tells the assistant what the user sees in the SQL
// editor they worked in last, and run_in_editor opens SQL of the assistant in a new SQL editor and runs it there once the
// user says yes in VS Code, so that its result lands in the results panel and the guards of the editor apply. Free of the
// VS Code API.
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import * as z from 'zod';
import type { SqlTokenizer } from '../dependencies/parser';
import type { ResultsRunState } from '../grid/results-model';
import { maskSecrets } from '../secrets';
import type { SessionMode, TransactionState } from '../sql/session';
import { maskSecretStatements } from '../sql/history-mask';
import { splitScript, statementSpans, withoutBom } from '../sql/script';
import { statementKind } from '../sql/statement-kind';
import { answer, CONNECTION } from './answer';
import type { AnswerEnv } from './answer';
import { moduleNamed, profileNamed, ToolError } from './catalog';
import type { CatalogSource } from './catalog';
import { MAX_RESULT_CHARACTERS, readableError } from './execute';

/** The most characters of the text of a document that `editor_context` returns. */
export const MAX_TEXT_CHARACTERS = 20_000;
/** The most characters of one statement of a run. */
const MAX_STATEMENT_CHARACTERS = 4000;
/** The most statements and result sets of a run that are told. */
const MAX_STATEMENTS = 50;
/** The most characters of the reason that the assistant gives for a run. */
const MAX_REASON_CHARACTERS = 300;

/** A SQL editor of aantje as the VS Code side sees it. */
export interface EditorDocument {
  readonly name: string;
  readonly text: string;
  /** UTF-16 offsets of the selection; the same for a cursor. */
  readonly selection: { readonly start: number; readonly end: number };
  /** Undefined while the document has no connection. */
  readonly connection?: {
    readonly name: string;
    /** The kind of the catalog, or the module of a connection of a module. */
    readonly kind: string;
    readonly mode: SessionMode;
    /** The profile of the connection is read-only. */
    readonly readOnly: boolean;
    readonly running: boolean;
    readonly transaction: TransactionState;
  };
  /** What the results of the document show last. */
  readonly lastRun?: ResultsRunState;
}

/** A run that an assistant asks for: the question in VS Code says what `question` says. */
export interface EditorRunRequest {
  readonly connectionId: string;
  readonly sql: string;
  readonly question: string;
  readonly signal: AbortSignal;
}

/**
 * What came of it: the user said no (`declined`), nothing ran because the dialog of the parameters was closed
 * (`not-run`), or it ran (`ran`, which may hold failed statements) or was stopped (`cancelled`: a stop, or Cancel in a
 * question of the editor or in the commit message).
 */
export type EditorRunOutcome =
  | { readonly kind: 'declined' | 'not-run'; readonly editor?: string }
  | { readonly kind: 'ran' | 'cancelled'; readonly editor: string; readonly run?: ResultsRunState };

/** The SQL editors of VS Code. */
export interface EditorPort {
  /** The open SQL editor of that name, else the one the user worked in last; undefined when there is none. */
  editor(name?: string): EditorDocument | undefined;
  /** The open SQL editors with the names of their connections. */
  editors(): readonly { readonly name: string; readonly connection?: string }[];
  /** Opens the SQL in a new SQL editor of the connection and runs it there after the user said yes. */
  run(request: EditorRunRequest): Promise<EditorRunOutcome>;
}

export interface EditorToolsEnv {
  readonly port: EditorPort;
  readonly tokenizer: SqlTokenizer;
  /** `aantje.mcp.maxRows`: 0 tells no rows, no counts and only the errors that quote no value (#422). */
  readonly sampleRows: () => number;
}

type Env = EditorToolsEnv & CatalogSource & AnswerEnv;

const VALUE = z.union([z.string(), z.number(), z.boolean(), z.null()]);

const RUN = z.object({
  outcome: z.enum(['running', 'succeeded', 'failed', 'cancelled']),
  elapsedMs: z.number().optional(),
  transaction: z.enum(['none', 'open', 'aborted']).optional(),
  statements: z.array(
    z.object({
      index: z.number(),
      sql: z.string(),
      status: z.enum(['running', 'ok', 'error', 'not-run']),
      summary: z.string().optional(),
      elapsedMs: z.number().optional(),
      error: z
        .object({
          message: z.string(),
          line: z.number().optional().describe('The line in the statement, from 1.'),
          column: z.number().optional().describe('The column in that line, from 1.'),
        })
        .optional(),
    }),
  ),
  results: z.array(
    z.object({
      statement: z.number(),
      columns: z.array(z.object({ name: z.string(), type: z.string() })),
      rows: z.number().optional(),
      truncated: z.boolean().optional(),
      sample: z.array(z.array(VALUE)).optional(),
    }),
  ),
  cut: z.boolean().optional().describe('More statements or rows than the answer holds.'),
});

const SPAN = z.object({ text: z.string(), startLine: z.number(), endLine: z.number() });

const CONTEXT = z.object({
  editor: z.string(),
  connection: z
    .object({
      name: z.string(),
      kind: z.string(),
      mode: z.enum(['read-write', 'read-only']),
      readOnly: z.boolean(),
      running: z.boolean(),
      transaction: z.enum(['none', 'open', 'aborted']),
    })
    .optional(),
  selection: SPAN.optional(),
  statementAtCursor: SPAN.optional(),
  text: z.string(),
  textCut: z.boolean(),
  lastRun: RUN.optional(),
  otherEditors: z.array(z.object({ name: z.string(), connection: z.string().optional() })),
});

const RAN = z.object({
  connection: z.string(),
  outcome: z.enum(['ran', 'declined', 'not-run', 'cancelled']),
  editor: z.string().optional(),
  run: RUN.optional(),
});

/** The 1-based line of a UTF-16 offset. */
function lineAt(text: string, offset: number): number {
  let line = 1;
  for (let at = text.indexOf('\n'); at !== -1 && at < offset; at = text.indexOf('\n', at + 1)) line++;
  return line;
}

/** A text as it may go to the client: the secrets aantje knows and those that its statements hand over, masked. */
function masked(redact: (text: string) => string, text: string): { text: string; hidden: readonly string[] } {
  return maskSecretStatements(redact(text));
}

const cut = (text: string, max: number): string => (text.length > max ? `${text.slice(0, max)}…` : text);

/** The statement at the offset, as Run Statement at Cursor picks it; undefined when the text has none. */
async function statementAt(tokenizer: SqlTokenizer, text: string, offset: number) {
  const source = withoutBom(text);
  const statements = splitScript(source, await tokenizer.tokenize(source));
  return statements.findLast((statement) => statement.offset <= offset) ?? statements[0];
}

/**
 * The run as the client may read it: rows only up to `sampleRows`, and while that is 0 no counts and the errors as
 * `readableError` gives them. Tabs of the profiler and the tips are left out.
 */
export function runOf(
  run: ResultsRunState,
  sampleRows: number,
  redact: (text: string) => string,
): z.infer<typeof RUN> {
  const counts = sampleRows > 0;
  const statements = run.statements.slice(0, MAX_STATEMENTS).map((statement) => {
    const sql = masked(redact, statement.sql);
    const position = statement.error?.position;
    const relative = position && position.offset - statement.offset;
    const before =
      relative !== undefined && relative >= 0 && relative <= statement.sql.length
        ? statement.sql.slice(0, relative)
        : undefined;
    return {
      index: statement.index,
      sql: cut(sql.text, MAX_STATEMENT_CHARACTERS),
      status: statement.status,
      ...(counts && statement.summary !== '' && { summary: statement.summary }),
      ...(statement.elapsedMs !== undefined && { elapsedMs: statement.elapsedMs }),
      ...(statement.error && {
        error: {
          message: maskSecrets(readableError(sampleRows, redact(statement.error.message)), sql.hidden),
          ...(before !== undefined && {
            line: lineAt(before, before.length),
            column: before.length - before.lastIndexOf('\n'),
          }),
        },
      }),
    };
  });
  const sets = run.resultSets.filter((set) => set.view === undefined && set.profile === undefined);
  let budget = MAX_RESULT_CHARACTERS;
  let rowsCut = false;
  const results = sets.slice(0, MAX_STATEMENTS).map((set) => {
    const sample = counts
      ? set.rows
          .slice(0, sampleRows)
          .map((row) => row.map((value) => (typeof value === 'string' ? redact(value) : value)))
      : [];
    // Rows beyond the size of an answer are left out from the end, over all result sets.
    while (sample.length > 0 && JSON.stringify(sample).length > budget) {
      sample.splice(Math.floor(sample.length / 2));
      rowsCut = true;
    }
    budget -= JSON.stringify(sample).length;
    return {
      statement: set.statement,
      columns: set.columns.map(({ name, type }) => ({ name, type })),
      ...(counts && { rows: set.rows.length, truncated: set.truncated, sample }),
    };
  });
  const { end } = run;
  return {
    outcome:
      end === undefined ? 'running' : end.cancelled ? 'cancelled' : end.failed ? 'failed' : 'succeeded',
    ...(end && { elapsedMs: end.elapsedMs, transaction: end.inTransaction }),
    statements,
    results,
    ...((rowsCut || run.statements.length > MAX_STATEMENTS || sets.length > MAX_STATEMENTS) && { cut: true }),
  };
}

/** What `editor_context` answers for a document. */
export async function editorContext(
  env: Pick<EditorToolsEnv, 'tokenizer'> & Pick<AnswerEnv, 'redact'>,
  document: EditorDocument,
  others: readonly { readonly name: string; readonly connection?: string }[],
  sampleRows: number,
): Promise<z.infer<typeof CONTEXT>> {
  const { text, selection } = document;
  const span = (start: number, end: number) => ({
    text: cut(masked(env.redact, text.slice(start, end)).text, MAX_TEXT_CHARACTERS),
    startLine: lineAt(text, start),
    endLine: lineAt(text, end),
  });
  const selected = text.slice(selection.start, selection.end).trim() !== '';
  // Without a selection the statement at the cursor; a text that DuckDB cannot tokenize has none.
  const atCursor = selected
    ? undefined
    : await statementAt(env.tokenizer, text, selection.start).catch(() => undefined);
  const whole = masked(env.redact, text).text;
  return {
    editor: document.name,
    ...(document.connection && { connection: document.connection }),
    ...(selected && { selection: span(selection.start, selection.end) }),
    ...(atCursor && { statementAtCursor: span(atCursor.offset, atCursor.offset + atCursor.sql.length) }),
    text: cut(whole, MAX_TEXT_CHARACTERS),
    textCut: whole.length > MAX_TEXT_CHARACTERS,
    ...(document.lastRun && { lastRun: runOf(document.lastRun, sampleRows, env.redact) }),
    otherEditors: others.filter(({ name }) => name !== document.name).map((other) => ({ ...other })),
  };
}

/** The id of the connection of that name: a lake of the explorer or a connection of a module. */
function connectionIdOf(env: CatalogSource, name: string): { id: string; name: string } {
  const own = moduleNamed(env, name);
  if (own) return { id: own.id, name: own.name };
  const profile = profileNamed(env, name);
  return { id: profile.id, name: profile.name };
}

/** What a text of a client holds: how many statements, and whether one of them may change data or objects. */
export async function scriptFacts(
  tokenizer: SqlTokenizer,
  sql: string,
): Promise<{ readonly statements: number; readonly changes: boolean }> {
  const spans = statementSpans(await tokenizer.tokenize(withoutBom(sql)));
  if (spans.length === 0) throw new ToolError('The text holds no statement.');
  return {
    statements: spans.length,
    changes: spans.some(({ tokens }) => statementKind(tokens) !== 'reads'),
  };
}

/** The question in VS Code: how many statements, whether one can change data, and the reason of the assistant. */
function runQuestion(
  facts: { readonly statements: number; readonly changes: boolean },
  connection: string,
  reason: string | undefined,
): string {
  const what = facts.statements === 1 ? 'a statement' : `${facts.statements} statements`;
  const does = facts.changes ? 'that can change data or objects' : 'that only read';
  const why = reason?.replace(/\s+/g, ' ').trim();
  return `Run ${what} ${does} on "${connection}"? It opens in a new SQL editor and runs there.${
    why ? ` The reason given: ${cut(why, MAX_REASON_CHARACTERS)}` : ''
  }`;
}

export function registerEditorTools(server: McpServer, env: Env): void {
  server.registerTool(
    'editor_context',
    {
      title: 'Context of the SQL editor',
      description: `What the user sees in the SQL editor of aantje they worked in last (or in the open one named by editor): its connection, session mode and transaction, the selection or else the statement at the cursor, the text of the document, the last run with its statements, their errors and the columns of its results, and the other open SQL editors. Call it first when the user speaks of "this query", "my selection", "the error" or "the result". The rows of the results only up to aantje.mcp.maxRows (${env.sampleRows()} now); while that is 0 the answer holds no counts, and an error that can quote a value of the data is told by its kind only.`,
      inputSchema: z.object({
        editor: z
          .string()
          .optional()
          .describe('The name of an open SQL editor, as otherEditors lists it; else the last active one.'),
      }),
      outputSchema: CONTEXT,
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    (args) =>
      answer(env, { tool: 'editor_context', args }, () => {
        const document = env.port.editor(args.editor);
        if (!document) {
          const open = env.port.editors().map(({ name }) => `"${name}"`);
          throw new ToolError(
            args.editor === undefined || open.length === 0
              ? 'No SQL editor is open in VS Code. The user opens one with New Query on a connection in the aantje explorer.'
              : `No open SQL editor is named "${args.editor}". Open ones: ${open.join(', ')}.`,
          );
        }
        return editorContext(env, document, env.port.editors(), env.sampleRows());
      }),
  );

  server.registerTool(
    'run_in_editor',
    {
      title: 'Run SQL in a SQL editor',
      description:
        'Opens SQL in a new SQL editor of aantje bound to the connection and runs it there once the user says yes in a dialog of VS Code; the user can say no. The result shows in the results panel of that editor (grid and chart), and the guards of the editor apply: its session mode, the commit message of a change of a lake, the questions before UPDATE or DELETE without WHERE. A script of several statements runs as a whole, statements that change data too. Answers whether it ran and how, as editor_context tells a run. Use open_sql to hand over SQL without running it, and explain to check a query first.',
      inputSchema: z.object({
        connection: CONNECTION,
        sql: z.string().describe('The SQL to run: one statement or a script.'),
        reason: z
          .string()
          .optional()
          .describe(
            `One sentence for the user why to run it; at most ${MAX_REASON_CHARACTERS} characters are shown.`,
          ),
      }),
      outputSchema: RAN,
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
    },
    (args, { signal }) =>
      answer(
        env,
        { tool: 'run_in_editor', connection: args.connection, statement: args.sql, args },
        async () => {
          const target = connectionIdOf(env, args.connection);
          const question = runQuestion(await scriptFacts(env.tokenizer, args.sql), target.name, args.reason);
          const outcome = await env.port.run({ connectionId: target.id, sql: args.sql, question, signal });
          return {
            connection: target.name,
            outcome: outcome.kind,
            ...(outcome.editor !== undefined && { editor: outcome.editor }),
            ...('run' in outcome && outcome.run && { run: runOf(outcome.run, env.sampleRows(), env.redact) }),
          };
        },
      ),
  );
}
