// The searches of the open panels, one per connection and scope: a new search there stops the one that runs, closing the
// panel stops it too. The outcome of each table goes to the page in batches, so a lake of thousands of tables does not
// flood it.
import { isAantjeError, messageOf, userMessageOf } from '../errors';
import type { Logger } from '../log';
import { applySearchEvents, runningData, searchTitle } from './model';
import type { SearchData, SearchEvent, SearchOptions, SearchScope, SearchTable, TableOutcome } from './model';

/** What is searched: the scope of a connection at the snapshot its tree shows. */
export interface SearchTarget {
  readonly connectionId: string;
  readonly connectionName: string;
  readonly scope: SearchScope;
  readonly snapshot: number;
  /** The tree was pinned to the snapshot. */
  readonly pinned: boolean;
  /** A DuckDB database without DuckLake (#512): no snapshot and no data files to name. */
  readonly plain?: true;
}

/** The part of `ReportPanels` that the controller uses. */
export interface SearchPanels {
  show(key: string, title: string, data: SearchData): void;
  update(key: string, data: SearchData, message: unknown): void;
}

export interface Timer {
  set(fn: () => void, ms: number): unknown;
  clear(handle: unknown): void;
}

interface SearchControllerEnv {
  readonly panels: SearchPanels;
  readonly logger: Pick<Logger, 'warn'>;
  /** Searches the tables; `onTable` gets each table's outcome as it ends. Rejects with `ABORTED` on a cancel. */
  readonly search: (
    target: SearchTarget,
    options: SearchOptions,
    tables: readonly SearchTable[],
    onTable: (tableId: number, outcome: TableOutcome) => void,
    signal: AbortSignal,
  ) => Promise<void>;
  /** The timer that batches the outcomes; tests drive it by hand. */
  readonly timer?: Timer;
  readonly now?: () => Date;
}

interface Session {
  readonly target: SearchTarget;
  readonly options: SearchOptions;
  data: SearchData;
  readonly abort: AbortController;
  pending: SearchEvent[];
  handle?: unknown;
}

export interface SearchController {
  /** Shows the panel of the target and starts the search there; one that runs there stops. */
  start(target: SearchTarget, options: SearchOptions, tables: readonly SearchTable[]): void;
  /** What a panel searched, for a Refresh; undefined for a key without a panel. */
  searchOf(key: string): { readonly target: SearchTarget; readonly options: SearchOptions } | undefined;
  /** The keys of the panels of a connection. */
  keysOf(connectionId: string): string[];
  cancel(key: string): void;
  /** The user closed the panel: its search stops. */
  close(key: string): void;
  dispose(): void;
}

/** The key of a panel: the connection and the scope. */
export const searchKey = (connectionId: string, scope: SearchScope): string =>
  JSON.stringify([connectionId, scope.kind, scope.kind === 'lake' ? null : scope.id]);

// Outcomes wait this long for the next batch.
const BATCH_MS = 150;

const BY_TIMEOUT: Timer = {
  set: (fn, ms) => setTimeout(fn, ms),
  clear: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
};

export function createSearchController(env: SearchControllerEnv): SearchController {
  const sessions = new Map<string, Session>();
  const timer = env.timer ?? BY_TIMEOUT;
  const now = env.now ?? (() => new Date());

  function flush(key: string, session: Session): void {
    if (session.handle !== undefined) timer.clear(session.handle);
    session.handle = undefined;
    const events = session.pending;
    session.pending = [];
    if (events.length === 0 || sessions.get(key) !== session) return;
    session.data = applySearchEvents(session.data, events);
    env.panels.update(key, session.data, { type: 'searchData', data: { events } });
  }

  function queue(key: string, session: Session, event: SearchEvent): void {
    session.pending.push(event);
    if (event.type === 'end') {
      flush(key, session);
      return;
    }
    session.handle ??= timer.set(() => {
      session.handle = undefined;
      flush(key, session);
    }, BATCH_MS);
  }

  async function run(key: string, session: Session, tables: readonly SearchTable[]): Promise<void> {
    const { target, options, abort } = session;
    try {
      await env.search(
        target,
        options,
        tables,
        (tableId, outcome) => queue(key, session, { type: 'table', tableId, outcome }),
        abort.signal,
      );
      queue(key, session, { type: 'end', status: 'done' });
    } catch (error) {
      const stopped = abort.signal.aborted || (isAantjeError(error) && error.code === 'ABORTED');
      if (!stopped && !isAantjeError(error)) env.logger.warn(`Search Data failed: ${messageOf(error)}`);
      queue(
        key,
        session,
        stopped
          ? { type: 'end', status: 'cancelled' }
          : { type: 'end', status: 'failed', message: userMessageOf(error) },
      );
    }
  }

  return {
    start(target, options, tables) {
      const key = searchKey(target.connectionId, target.scope);
      sessions.get(key)?.abort.abort();
      const data = runningData(
        {
          connection: target.connectionName,
          scope: target.scope,
          snapshot: target.snapshot,
          pinned: target.pinned,
          ...(target.plain ? { plain: true as const } : {}),
          options,
          tables,
        },
        now().toISOString(),
      );
      const session: Session = { target, options, data, abort: new AbortController(), pending: [] };
      sessions.set(key, session);
      env.panels.show(key, searchTitle(data), data);
      run(key, session, tables).catch((error: unknown) => {
        env.logger.warn(`Search Data ended unexpectedly: ${userMessageOf(error)}`);
      });
    },
    searchOf(key) {
      const session = sessions.get(key);
      return session && { target: session.target, options: session.options };
    },
    keysOf(connectionId) {
      return [...sessions]
        .filter(([, session]) => session.target.connectionId === connectionId)
        .map(([key]) => key);
    },
    cancel(key) {
      sessions.get(key)?.abort.abort();
    },
    close(key) {
      sessions.get(key)?.abort.abort();
      sessions.delete(key);
    },
    dispose() {
      for (const session of sessions.values()) session.abort.abort();
      sessions.clear();
    },
  };
}
