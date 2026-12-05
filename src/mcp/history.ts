// The MCP Query History (#510): the calls of the tools of aantje's MCP server per connection, in VS Code's global state
// of this machine, as the Query History keeps the statements of the SQL editor. `answer` records a call that gives its
// arguments and names a lake that the explorer has connected. Free of the VS Code API.
import { wholeNumberOf } from '../data/settings';
import {
  isBoolean,
  isCount,
  isFiniteNumber,
  isObject,
  isOneOf,
  isOptional,
  isShape,
  isString,
} from '../guards';
import { maskSecrets, SECRET_MASK } from '../secrets';
import { cutToBytes, MAX_SQL_BYTES } from '../sql/history';
import type { HistoryMemento } from '../sql/history';
import { maskSecretStatements, namesSecret } from '../sql/history-mask';
import { named } from './catalog';
import type { CatalogSource } from './catalog';

/** How a tool call ended; `refused` when aantje did not run what the client asked (`ToolOutcome`). */
export type CallStatus = 'ok' | 'failed' | 'cancelled' | 'refused';

/** A tool call as `answer` saw it, before it is masked and stored. */
export interface RecordedCall {
  readonly tool: string;
  /** The name that the client gave in its `initialize`. */
  readonly client?: string;
  /** Milliseconds since 1970 when it started. */
  readonly startedAt: number;
  readonly elapsedMs: number;
  readonly status: CallStatus;
  /** The SQL that the client handed over, for a tool with a statement. */
  readonly sql?: string;
  /** The arguments as the client sent them, for a tool without a statement. */
  readonly args?: Readonly<Record<string, unknown>>;
  /** The rows of the result; `partial` when it had more than were read. */
  readonly rows?: number;
  readonly partial?: boolean;
  /** What the client was told of the failure. */
  readonly error?: string;
}

/**
 * A stored call: masked, its arguments as JSON text, the statement or the arguments at most `MAX_SQL_BYTES` long (`cut`
 * when they were longer), `seq` unique per connection.
 */
export interface McpHistoryEntry extends Omit<RecordedCall, 'args'> {
  readonly seq: number;
  readonly args?: string;
  readonly cut?: boolean;
}

/** Where the record of a tool call goes (`AnswerEnv.history`). */
export interface ToolHistory {
  /**
   * Called when a call starts, with the connection as the client named it: the function that takes the record of the
   * call when it ends, or undefined when the name is no lake that the explorer has connected (the call is only logged).
   */
  begin(connection: string): ((call: RecordedCall) => void) | undefined;
}

// The setting `aantje.mcp.historySize` and its limits; keep them in step with package.json.
const DEFAULT_SIZE = 100;
const MAX_SIZE = 1000;
const MAX_ERROR_LENGTH = 4000;
const MAX_CLIENT_LENGTH = 80;

/** The global state key; its value maps a connection id to its calls, newest first. */
export const MCP_HISTORY_KEY = 'aantje.mcp.queryHistory';

/** The calls kept per connection; 0 records nothing and keeps nothing. */
export function mcpHistorySizeOf(value: unknown): number {
  return wholeNumberOf(value, { min: 0, max: MAX_SIZE, fallback: DEFAULT_SIZE });
}

const isEntry = isShape({
  tool: isString,
  client: isOptional(isString),
  seq: isCount,
  startedAt: isFiniteNumber,
  elapsedMs: isFiniteNumber,
  status: isOneOf('ok', 'failed', 'cancelled', 'refused'),
  sql: isOptional(isString),
  args: isOptional(isString),
  rows: isOptional(isCount),
  partial: isOptional(isBoolean),
  error: isOptional(isString),
  cut: isOptional(isBoolean),
}) as (value: unknown) => value is McpHistoryEntry;

/**
 * The tool calls per connection. The texts are masked before they are stored; the store never rejects a write it cannot
 * make, it logs it.
 */
export class McpHistory {
  private readonly listeners = new Set<(connectionId: string | undefined) => void>();

  constructor(
    private readonly memento: HistoryMemento,
    /** `aantje.mcp.historySize`, read at every call. */
    private readonly size: () => number,
    private readonly log: (message: string, error: unknown) => void,
    /** Masks every secret that aantje knows on this machine. */
    private readonly redact: (text: string) => string = (text) => text,
  ) {}

  /** Whether the history is on; with size 0 the tree shows no folder. */
  shown(): boolean {
    return this.size() > 0;
  }

  /** The calls of a connection, newest first; a stored value that is not a call is skipped. */
  entries(connectionId: string): readonly McpHistoryEntry[] {
    const list = this.stored()[connectionId];
    return Array.isArray(list) ? list.filter(isEntry).slice(0, this.size()) : [];
  }

  /** Adds a call as the newest of its connection. */
  record(connectionId: string, call: RecordedCall): Promise<void> {
    try {
      const size = this.size();
      if (size === 0) return Promise.resolve();
      const entries = this.entries(connectionId);
      const entry = { ...storedCall(call, this.redact), seq: (entries[0]?.seq ?? 0) + 1 };
      return this.write(connectionId, [entry, ...entries].slice(0, size));
    } catch (error) {
      // A tool call must not fail because it could not be recorded.
      this.log('The MCP Query History could not record a tool call.', error);
      return Promise.resolve();
    }
  }

  /** Clear MCP Query History, and the removal of a connection: its calls go. */
  clear(connectionId: string): Promise<void> {
    return this.write(connectionId, []);
  }

  /** Keeps the newest `size` calls per connection; with 0 all of them go. */
  async trim(): Promise<void> {
    const size = this.size();
    const all = this.stored();
    if (size === 0) {
      if (Object.keys(all).length > 0) await this.save(undefined, undefined);
      return;
    }
    for (const [connectionId, list] of Object.entries(all)) {
      if (Array.isArray(list) && list.length > size)
        await this.write(connectionId, this.entries(connectionId));
    }
  }

  /** The listener gets the connection whose calls changed, or undefined for all. */
  onDidChange(listener: (connectionId: string | undefined) => void): { dispose(): void } {
    this.listeners.add(listener);
    return { dispose: () => void this.listeners.delete(listener) };
  }

  private stored(): Record<string, unknown> {
    const value = this.memento.get(MCP_HISTORY_KEY);
    return isObject(value) ? value : {};
  }

  private write(connectionId: string, entries: readonly McpHistoryEntry[]): Promise<void> {
    const rest = Object.fromEntries(Object.entries(this.stored()).filter(([id]) => id !== connectionId));
    const next = entries.length > 0 ? { ...rest, [connectionId]: entries } : rest;
    return this.save(Object.keys(next).length > 0 ? next : undefined, connectionId);
  }

  // The memento takes the value at once and persists it later, so a read right after sees it.
  private async save(value: unknown, connectionId: string | undefined): Promise<void> {
    const saving = this.memento.update(MCP_HISTORY_KEY, value);
    for (const listener of [...this.listeners]) listener(connectionId);
    try {
      await saving;
    } catch (error) {
      this.log('The MCP Query History could not be saved.', error);
    }
  }
}

/**
 * The call as it is stored: the secrets that aantje knows masked in the statement, the arguments, the error and the name
 * of the client, and the values that the statement or an argument hands over as secrets (`maskSecretStatements`, an
 * argument named like a secret); the statement or the arguments then cut at `MAX_SQL_BYTES`.
 */
function storedCall(call: RecordedCall, redact: (text: string) => string): Omit<McpHistoryEntry, 'seq'> {
  const hidden: string[] = [];
  const hide = (text: string): string => {
    const masked = maskSecretStatements(redact(text));
    hidden.push(...masked.hidden);
    return masked.text;
  };
  const { args, client, error, sql, ...facts } = call;
  // Masking a huge text costs time; what lies beyond twice the limit is cut off anyway.
  const whole =
    sql === undefined
      ? args === undefined
        ? undefined
        : JSON.stringify(maskedArgs(args, hide))
      : hide(sql.slice(0, 2 * MAX_SQL_BYTES));
  const text = whole === undefined ? undefined : cutToBytes(whole, MAX_SQL_BYTES);
  const cut = text !== whole || (sql !== undefined && sql.length > 2 * MAX_SQL_BYTES);
  return {
    ...facts,
    ...(text === undefined ? {} : sql === undefined ? { args: text } : { sql: text }),
    ...(cut && { cut: true }),
    ...(client === undefined ? {} : { client: redact(client).slice(0, MAX_CLIENT_LENGTH) }),
    ...(error === undefined ? {} : { error: maskSecrets(redact(error), hidden).slice(0, MAX_ERROR_LENGTH) }),
  };
}

/** The arguments with every text masked (`hide`), and the whole value of an argument whose name says it is a secret. */
function maskedArgs(value: unknown, hide: (text: string) => string, name?: string): unknown {
  if (name !== undefined && namesSecret(name)) return SECRET_MASK;
  if (typeof value === 'string') return hide(value);
  if (Array.isArray(value)) return value.map((item) => maskedArgs(item, hide));
  if (isObject(value)) {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, maskedArgs(item, hide, key)]));
  }
  return value;
}

/**
 * The hook of `answer` on `history`: a call is recorded when the connection that it names is a lake that the explorer has
 * connected (`source`), found as the tools find it, by the same spelling or else ignoring case. A name that is unknown,
 * ambiguous or not connected, and every call while the history is off, records nothing.
 */
export function toolHistory(
  history: Pick<McpHistory, 'shown' | 'record'>,
  source: Pick<CatalogSource, 'profiles' | 'catalog'>,
): ToolHistory {
  return {
    begin(connection) {
      if (!history.shown()) return undefined;
      const found = named(source.profiles(), connection);
      const [profile] = found;
      if (!profile || found.length > 1 || source.catalog(profile.id) === undefined) return undefined;
      return (call) => void history.record(profile.id, call);
    },
  };
}
