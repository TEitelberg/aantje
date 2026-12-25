// The VS Code side of the MCP tools that run a statement: their read-only sessions, which close when the explorer
// disconnects the connection or a module no longer lists it; the trust in views; the performance tips; the settings; open_sql.
import * as vscode from 'vscode';
import type { ConnectionProfile } from '../connections/profile';
import { maxRowsOf, timeoutMsOf, wholeNumberOf } from '../data/settings';
import type { SqlTokenizer } from '../dependencies/parser';
import { messageOf } from '../errors';
import type { Logger } from '../log';
import { optionalConnections } from '../optional/connections';
import { connectionOf } from '../optional/context';
import type { OptionalService } from '../optional/types.vscode';
import { performanceTips } from '../tips/connection';
import type { TipsEnv } from '../tips/connection';
import type { CatalogTree } from '../tree/model';
import type { ExecuteToolsEnv } from './execute-tools';
import type { PlainDatabases } from '../plain/registry';
import { openMcpPlainSession, openMcpSession } from './open-session';
import { McpSessions, sessionsToClose } from './sessions';

/** The largest `aantje.mcp.maxRows`; keep in step with its maximum in package.json. */
const MAX_SAMPLE_ROWS = 1000;

export interface ExecuteCore extends TipsEnv {
  readonly catalogTree: Pick<CatalogTree, 'reader' | 'state' | 'onDidChange' | 'connect' | 'disconnect'>;
  /** The shared databases of the DuckDB connections without DuckLake, whose MCP sessions take connections of them (#512). */
  readonly plainDatabases?: Pick<PlainDatabases, 'close' | 'onWillClose'>;
  readonly trust: { isTrusted(profile: ConnectionProfile): boolean };
  /** aantje's question whether to trust the views of a connection; throws on a decline. */
  readonly confirmViewsOf: (profile: ConnectionProfile, asker?: string) => Promise<void>;
  /** What the optional modules add to a session (#170); without it a session gets nothing. */
  readonly optional?: Pick<OptionalService, 'addOns'>;
}

export interface ExecuteShared {
  readonly logger: Logger;
  readonly parser: SqlTokenizer;
  readonly dataActions: { openSql(connectionId: string, text: string): Promise<void> };
}

const setting = (name: string): unknown => vscode.workspace.getConfiguration('aantje').get<unknown>(name);

export interface ExecuteTools {
  readonly env: ExecuteToolsEnv;
  /** Closes the sessions, as when the server stops. */
  closeSessions(): Promise<void>;
  /** Stops following the explorer at once; the sessions close after the calls that use them. */
  dispose(): void;
}

export function createExecuteTools(
  core: ExecuteCore,
  { logger, parser, dataActions }: ExecuteShared,
): ExecuteTools {
  const sampleRows = (): number =>
    wholeNumberOf(setting('mcp.maxRows'), { min: 0, max: MAX_SAMPLE_ROWS, fallback: 0 });
  // DuckDB invalidated a shared database: it closes, and a connected explorer opens it again (#512).
  const reopen = async (id: string): Promise<void> => {
    if (core.catalogTree.state(id).status !== 'connected') return core.plainDatabases?.close(id);
    await core.catalogTree.disconnect(id);
    await core.catalogTree.connect(id);
  };
  const sessions = new McpSessions({
    open: async (profile, signal) =>
      // A connection of a module of its own opens in the module (#185); it has no lake.
      profile.kind === 'module'
        ? optionalConnections.openSession(profile.id, 'mcp', signal)
        : profile.kind === 'plain'
          ? openMcpPlainSession(await core.quietAccess(profile, undefined), () => void reopen(profile.id))
          : openMcpSession(
              await core.quietAccess(profile, undefined),
              (await core.optional?.addOns({ place: 'mcp', connection: connectionOf(profile) })) ?? [],
              signal,
              // While no rows are handed out, DuckDB itself refuses every file and URL but the data of the lake (#458).
              sampleRows() <= 0,
            ),
    onError: (_, error) => logger.warn(`MCP: closing a session failed: ${messageOf(error)}`),
  });
  // A session keeps the lake open; it goes with the explorer's connection, so that a writable SQL editor can take the
  // lock of a DuckDB file after the editor disconnected the explorer, and so that the refresh after Edit Connection or
  // Set Storage Sign-in brings the new values. A connection of a module is never one of the explorer: it goes when its
  // module no longer lists it.
  const closeStale = (addOnsChanged = false): void => {
    const modules = optionalConnections.list().map((connection) => connection.id);
    const stale = sessionsToClose(sessions.connections(), {
      lake: (id) => core.catalogTree.state(id).status,
      modules,
      addOnsChanged,
    });
    for (const id of stale) void sessions.close(id);
  };
  // The settings of a module (also its switch) changed what it adds to a session: the open ones go, the next call opens
  // one with what the module adds now.
  const listeners = [
    core.catalogTree.onDidChange(() => closeStale()),
    // The connections of a shared database go back before it closes.
    ...(core.plainDatabases ? [core.plainDatabases.onWillClose((id) => sessions.close(id))] : []),
    optionalConnections.onDidChange(() => closeStale(true)),
    // Whether the session refuses the files is decided when it opens: the next call opens one for the setting of now.
    vscode.workspace.onDidChangeConfiguration((event) => {
      if (event.affectsConfiguration('aantje.mcp.maxRows')) closeStale(true);
    }),
  ];
  return {
    env: {
      sessions,
      tokenizer: parser,
      trust: {
        trusted: (profile) => core.trust.isTrusted(profile),
        confirm: (profile) => core.confirmViewsOf(profile, 'An MCP client'),
      },
      tips: performanceTips(core, logger),
      timeoutMs: () => timeoutMsOf(setting('queryTimeoutSeconds')),
      resultRows: () => maxRowsOf(setting('sql.maxRows')),
      sampleRows,
      openSql: (connectionId, text) => dataActions.openSql(connectionId, text),
    },
    closeSessions: () => sessions.dispose(),
    dispose() {
      for (const listener of listeners) listener.dispose();
      sessions.dispose().catch((error: unknown) => logger.error('MCP: closing the sessions failed.', error));
    },
  };
}
