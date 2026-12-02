// The SQL sessions of the MCP tools that run a statement: one read-only session per connection, opened on the first
// call, used by one call at a time, closed after ten idle minutes, when the profile changes and when the explorer
// disconnects (a connection of a module: when it is no longer listed). Never the session of a SQL editor. Free of the
// VS Code API.
import type { EditorConnection } from '../sql/editor-ports';
import type { SqlSession } from '../sql/session';

/** How long a session may stay unused before it closes. */
export const SESSION_IDLE_MS = 10 * 60 * 1000;

export interface McpSessionsEnv {
  /** Opens a read-only session of the connection; never shows a sign-in. */
  readonly open: (profile: EditorConnection, signal: AbortSignal) => Promise<SqlSession>;
  readonly idleMs?: number;
  readonly onError?: (connectionId: string, error: unknown) => void;
}

interface Entry {
  readonly signature: string;
  readonly session: Promise<SqlSession>;
  /** Stops the open of the session, not a call: only the shutdown does. */
  readonly opening: AbortController;
  /** The calls of the connection, one after the other. */
  queue: Promise<unknown>;
  /** The session was ended on purpose (a close, a switch of a module): a call that waits goes to the next session. */
  ended: boolean;
  timer: ReturnType<typeof setTimeout> | undefined;
}

export class McpSessions {
  private readonly entries = new Map<string, Entry>();
  private disposed = false;

  constructor(private readonly env: McpSessionsEnv) {}

  /** Runs `work` on the session of the connection once the calls before it have ended. */
  use<T>(
    profile: EditorConnection,
    signal: AbortSignal,
    work: (session: SqlSession) => Promise<T>,
  ): Promise<T> {
    // A call that arrives cancelled opens nothing.
    if (signal.aborted) return Promise.reject(signal.reason as Error);
    const entry = this.entryOf(profile);
    const before = entry.queue;
    let leave!: () => void;
    const left = new Promise<void>((resolve) => (leave = resolve));
    // The next call waits for the one before this call and for this call, so that a call that is cancelled while it
    // waits answers at once and still leaves the session to the call that holds it.
    entry.queue = Promise.all([before, left]);
    const run = async (): Promise<T> => {
      try {
        await untilAborted(before, signal);
        // The session was closed while this call waited (a switch of a module, an edit of the connection): what it holds
        // is out of date, so the call goes to the session that the next open makes (#435).
        if (entry.ended && !this.disposed) {
          leave();
          return await this.use(profile, signal, work);
        }
        // A call that waits for the open is not failed by the cancel of another call, only by its own.
        const session = await untilAborted(entry.session, signal);
        if (entry.timer) clearTimeout(entry.timer);
        try {
          return await work(session);
        } finally {
          // A session whose database DuckDB invalidated refuses every statement: the next call opens a new one.
          if (session.invalidated) void this.end(profile.id, entry);
          else this.idle(profile.id, entry);
        }
      } finally {
        leave();
      }
    };
    return run();
  }

  /** Closes the session of the connection, after the call that uses it. */
  async close(connectionId: string): Promise<void> {
    const entry = this.entries.get(connectionId);
    if (!entry) return;
    entry.ended = true;
    await this.end(connectionId, entry);
  }

  private async end(connectionId: string, entry: Entry): Promise<void> {
    if (this.entries.get(connectionId) === entry) this.entries.delete(connectionId);
    if (entry.timer) clearTimeout(entry.timer);
    await entry.queue;
    try {
      await (await entry.session).close();
    } catch (error) {
      // A session that never opened has nothing to close; its call reported the failure.
      this.env.onError?.(connectionId, error);
    }
  }

  /** The connections that have a session now. */
  connections(): string[] {
    return [...this.entries.keys()];
  }

  /** Closes every session; an open that is still going on is stopped, and the calls that wait for it fail. */
  async dispose(): Promise<void> {
    this.disposed = true;
    for (const entry of this.entries.values()) entry.opening.abort();
    await Promise.all(this.connections().map((id) => this.close(id)));
  }

  private entryOf(profile: EditorConnection): Entry {
    const signature = JSON.stringify(profile);
    const known = this.entries.get(profile.id);
    if (known?.signature === signature) return known;
    // The calls that wait for the old profile run with it, and the old session closes after them.
    if (known) void this.end(profile.id, known);
    const opening = new AbortController();
    const session = this.env.open(profile, opening.signal);
    const entry: Entry = {
      signature,
      session,
      opening,
      queue: Promise.resolve(),
      ended: false,
      timer: undefined,
    };
    session.then(
      // A session that opened for no call that waits is kept for the next call, and closes when idle.
      () => this.idle(profile.id, entry),
      // A session that failed to open is not kept: the next call opens a new one.
      () => {
        if (this.entries.get(profile.id) === entry) this.entries.delete(profile.id);
      },
    );
    this.entries.set(profile.id, entry);
    return entry;
  }

  private idle(connectionId: string, entry: Entry): void {
    if (this.entries.get(connectionId) !== entry) return;
    if (entry.timer) clearTimeout(entry.timer);
    entry.timer = setTimeout(() => void this.close(connectionId), this.env.idleMs ?? SESSION_IDLE_MS);
    entry.timer.unref?.();
  }
}

/** The promise, or the reason of the signal as soon as it aborts; the promise itself is left alone. */
function untilAborted<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    // The reason of a signal is any value; the caller (`runIn`) replaces it by an error of the tool.
    const stop = (): void => reject(signal.reason as Error);
    if (signal.aborted) return stop();
    signal.addEventListener('abort', stop, { once: true });
    const settle = (): void => signal.removeEventListener('abort', stop);
    promise.then(
      (value) => (settle(), resolve(value)),
      (error) => (settle(), reject(error as Error)),
    );
  });
}

/**
 * The sessions to close when the explorer or the list of the modules changed: those of a lake that the explorer does
 * not show as connected (also one that a refresh opens again, so that a new password or storage sign-in applies, and
 * one that was removed), and those of a connection of a module that is no longer listed. A connection of a module is
 * never one of the explorer, so its state there says nothing. When the settings of a module changed (`addOnsChanged`),
 * every session of a lake closes too: it was opened with the add-ons that the module gave then, and a module that was
 * switched off must not stay in it (#363).
 */
export function sessionsToClose(
  ids: readonly string[],
  state: {
    readonly lake: (id: string) => 'disconnected' | 'connecting' | 'connected' | 'error';
    readonly modules: readonly string[];
    readonly addOnsChanged?: boolean;
  },
): string[] {
  return ids.filter(
    (id) => !state.modules.includes(id) && (state.addOnsChanged === true || state.lake(id) !== 'connected'),
  );
}
