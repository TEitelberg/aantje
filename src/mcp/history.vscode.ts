// The VS Code side of the MCP Query History (#510): its store in the global state of VS Code on this machine, the
// setting `aantje.mcp.historySize` and Clear MCP Query History. Open as New Query, Copy SQL and Set as Favorite on a call
// with a statement are the commands of the Query History (`src/sql/history.vscode.ts`).
import * as vscode from 'vscode';
import type { Register } from '../command.vscode';
import type { Logger, SecretRegistry } from '../log';
import type { CatalogTree } from '../tree/model';
import { McpHistory, mcpHistorySizeOf } from './history';

const SETTING = 'mcp.historySize';

const historySize = (): number =>
  mcpHistorySizeOf(vscode.workspace.getConfiguration('aantje').get<unknown>(SETTING));

/** The MCP Query History in the global state of VS Code on this machine: not synchronised, not in the workspace. */
export function createMcpHistory(
  state: vscode.Memento,
  logger: Logger,
  secrets: Pick<SecretRegistry, 'redact'>,
): McpHistory {
  return new McpHistory(
    state,
    historySize,
    (message, error) => logger.error(message, error),
    (text) => secrets.redact(text),
  );
}

interface McpHistoryEnv {
  readonly history: McpHistory;
  readonly tree: Pick<CatalogTree, 'reread'>;
  readonly register: Register;
}

/** Clear MCP Query History, and the setting: a smaller size drops the oldest calls, 0 all of them and the folder. */
export function registerMcpHistory({ history, tree, register }: McpHistoryEnv): vscode.Disposable[] {
  let shown = history.shown();
  // A size of 0 that was set while VS Code was closed deletes what is stored.
  void history.trim();
  return [
    register('aantje.clearMcpQueryHistory', async (node) => {
      if (node) await history.clear(node.ref.connectionId);
    }),
    vscode.workspace.onDidChangeConfiguration((event) => {
      if (!event.affectsConfiguration(`aantje.${SETTING}`)) return;
      void history.trim();
      // Switching it on or off adds or removes the folder below every connection.
      if (history.shown() !== shown) {
        shown = history.shown();
        tree.reread();
      }
    }),
  ];
}
