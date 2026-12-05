// How every tool of aantje's MCP server answers, is logged and is recorded in the MCP Query History. Free of the VS Code
// API.
import * as z from 'zod';
import { isAantjeError, isAborted } from '../errors';
import type { Logger } from '../log';
import { ToolError } from './catalog';
import type { CallStatus, RecordedCall, ToolHistory } from './history';
import { shown } from './server';

export interface AnswerEnv {
  /** Masks the secrets aantje knows in a text that goes to the client. */
  readonly redact: (text: string) => string;
  readonly log: Pick<Logger, 'info' | 'error'>;
  /** The MCP Query History (#510); without it no call is recorded. */
  readonly history?: ToolHistory;
  /** The name that the client of the session gave in its `initialize`. */
  readonly client?: () => string | undefined;
}

/** What a tool tells `answer` of its call. */
export interface ToolCall {
  readonly tool: string;
  /** The connection as the client named it. */
  readonly connection?: string;
  /** The SQL that the client handed over: the log shows its start, the MCP Query History keeps it. Only SQL. */
  readonly statement?: string;
  /**
   * The arguments as the client sent them. A call that gives them and names a lake that the explorer has connected is
   * recorded in the MCP Query History of that connection: with its statement when it has one, else with these. This is
   * the hook of every tool, those of the optional modules too: a tool that gives its arguments is recorded.
   */
  readonly args?: Readonly<Record<string, unknown>>;
}

export const CONNECTION = z
  .string()
  .describe(
    'The name of a connection, as list_connections returns it. It must be connected in the explorer.',
  );
export const SCHEMA = z.string().describe('The name of a schema of the lake.');

// The arguments of a call without a statement in its log line, the connection left out (the line names it).
const argsLine = (args: Readonly<Record<string, unknown>>): string =>
  Object.entries(args)
    .filter(([name, value]) => name !== 'connection' && value !== undefined)
    .map(([name, value]) => `${name}=${typeof value === 'string' ? value : JSON.stringify(value)}`)
    .join(', ');

// The statement in a log line: one line, at most 200 characters.
const statementLine = (sql: string): string => {
  const line = sql.replace(/\s+/g, ' ').trim();
  return line.length > 200 ? `${line.slice(0, 199)}…` : line;
};

/** What the client is told of a failure: aantje's own message, never the text of an unexpected error. */
function clientMessage(error: unknown): string {
  if (error instanceof ToolError) return error.message;
  if (isAborted(error)) return 'The call was cancelled.';
  if (isAantjeError(error)) return error.userMessage;
  return 'Reading the catalog failed. The output channel of aantje has the details.';
}

/** How the MCP Query History lists a call that failed. */
function statusOf(error: unknown): CallStatus {
  if (error instanceof ToolError) return error.outcome;
  return isAborted(error) || (error instanceof Error && error.name === 'AbortError') ? 'cancelled' : 'failed';
}

/** The rows of a result: a list `rows` (cut when `truncated`), or the rows of its result that `profile` read. */
function rowsOf(result: Record<string, unknown>): Pick<RecordedCall, 'rows' | 'partial'> {
  const rows = Array.isArray(result.rows) ? result.rows.length : result.rowsRead;
  if (typeof rows !== 'number') return {};
  return { rows, ...((result.truncated === true || result.resultCut === true) && { partial: true }) };
}

type Ending = Pick<RecordedCall, 'status' | 'rows' | 'partial' | 'error'>;

/**
 * The function that records the end of the call, or undefined when it is not recorded: it gives no arguments, names no
 * connection, or names one that is no connected lake. Recording never fails the call.
 */
function recorder(env: AnswerEnv, call: ToolCall): ((ending: Ending) => void) | undefined {
  if (call.args === undefined || call.connection === undefined) return undefined;
  const failed = (error: unknown): undefined => {
    env.log.error('MCP: a tool call could not be recorded.', error);
    return undefined;
  };
  try {
    const record = env.history?.begin(call.connection);
    if (!record) return undefined;
    const started = performance.now();
    const startedAt = Date.now();
    const what = call.statement === undefined ? { args: call.args } : { sql: call.statement };
    return (ending) => {
      try {
        const client = env.client?.();
        record({
          tool: call.tool,
          ...(client ? { client: shown(client, '') } : {}),
          startedAt,
          elapsedMs: Math.round(performance.now() - started),
          ...what,
          ...ending,
        });
      } catch (error) {
        failed(error);
      }
    };
  } catch (error) {
    return failed(error);
  }
}

/**
 * Runs a tool, logs the call (the tool, the connection, the statement, the duration, and the size of the result or the
 * error) and records it (`ToolCall.args`). The result goes out structured and as the same JSON text, for clients that
 * read only text.
 */
export async function answer<T extends Record<string, unknown>>(
  env: AnswerEnv,
  call: ToolCall,
  read: () => T | Promise<T>,
) {
  const started = performance.now();
  const ended = recorder(env, call);
  const on = call.connection === undefined ? '' : ` on "${shown(call.connection, '?')}"`;
  // A call whose only argument is the connection, which the line names already, adds nothing.
  const subject = call.statement ?? (call.args === undefined ? undefined : argsLine(call.args) || undefined);
  const what = subject === undefined ? '' : ` [${env.redact(statementLine(subject))}]`;
  const line = `MCP: ${call.tool}${on}${what}`;
  const took = (): string => `${Math.round(performance.now() - started)} ms`;
  try {
    const structuredContent = await read();
    const text = JSON.stringify(structuredContent);
    env.log.info(`${line}: ${text.length} characters (${took()}).`);
    ended?.({ status: 'ok', ...rowsOf(structuredContent) });
    return { content: [{ type: 'text' as const, text }], structuredContent };
  } catch (error) {
    const message = env.redact(clientMessage(error));
    if (error instanceof ToolError || isAborted(error) || isAantjeError(error)) {
      env.log.info(`${line} failed (${took()}): ${message}`);
    } else {
      env.log.error(`${line} failed (${took()}).`, error);
    }
    ended?.({ status: statusOf(error), error: message });
    return { content: [{ type: 'text' as const, text: message }], isError: true };
  }
}
