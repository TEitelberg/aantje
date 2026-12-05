// The folders of aantje's own records below a connected connection: Query History with its Favorites, and MCP Query
// History (#510). They are read anew each time VS Code asks, not from the catalog. See docs/en/tree.md.
import type { CallStatus, McpHistory, McpHistoryEntry } from '../mcp/history';
import type { HistoryEntry, QueryHistory } from '../sql/history';
import { mcpCallDescription, mcpCallLabel, mcpCallTooltip } from './format';
import { favoriteNodes, folderNode, MCP_CALL_NODES, messageNode, OPEN_QUERY, queryNodes } from './nodes';
import type { TreeNode } from './refs';

/** The folders of the records that a change event names, the one of a run or of a tool call. */
export type RecordFolder = 'queryHistory' | 'mcpHistory';

export interface HistorySources {
  /** The statements the SQL editor ran and the favourites; without it, a connection has no folder Query History. */
  readonly queryHistory?: Pick<QueryHistory, 'shown' | 'entries' | 'favorites'>;
  /** The tool calls of the MCP server; without it, a connection has no folder MCP Query History. */
  readonly mcpHistory?: Pick<McpHistory, 'shown' | 'entries'>;
}

/** The folders of the records that a connected connection shows, while each is on (its size above 0). */
export function historyFolders(connection: TreeNode, sources: HistorySources): TreeNode[] {
  return [
    ...(sources.queryHistory?.shown() ? [folderNode(connection, { folder: 'queryHistory' })] : []),
    ...(sources.mcpHistory?.shown() ? [folderNode(connection, { folder: 'mcpHistory' })] : []),
  ];
}

/** The children of a folder of the records, newest first; undefined for any other node. */
export function historyChildren(
  node: TreeNode,
  sources: HistorySources,
  now: number,
): TreeNode[] | undefined {
  if (node.ref.kind !== 'folder') return undefined;
  const { connectionId } = node.ref;
  switch (node.ref.folder) {
    case 'queryHistory': {
      const favorites = sources.queryHistory?.favorites(connectionId) ?? [];
      return queryNodes(node, sources.queryHistory?.entries(connectionId) ?? [], now, favorites.length);
    }
    case 'favorites':
      return favoriteNodes(node, sources.queryHistory?.favorites(connectionId) ?? [], now);
    case 'mcpHistory':
      return mcpCallNodes(node, sources.mcpHistory?.entries(connectionId) ?? [], now);
    default:
      return undefined;
  }
}

// A failed, a cancelled and a refused call have icons of their own; a call without a statement has the icon of a tool.
const CALL_ICONS: Readonly<Record<Exclude<CallStatus, 'ok'>, string>> = {
  failed: 'error',
  cancelled: 'circle-slash',
  refused: 'shield',
};

/**
 * The tool calls below the folder MCP Query History, newest first. A call with a statement is a `query` node: a
 * double-click opens the statement as a new query, and Copy SQL and Set as Favorite take it, as on a statement of the
 * Query History. A call without one is a `detail` node with no command.
 */
export function mcpCallNodes(parent: TreeNode, entries: readonly McpHistoryEntry[], now: number): TreeNode[] {
  if (entries.length === 0) return [messageNode(parent, 'No tool calls yet.', 'info')];
  const { connectionId } = parent.ref;
  return entries.map((entry): TreeNode => {
    const shown = {
      id: `${parent.id}/q${entry.seq}`,
      label: mcpCallLabel(entry),
      description: mcpCallDescription(entry, now),
      tooltip: mcpCallTooltip(entry),
      hasChildren: false,
    };
    const icon = entry.status === 'ok' ? undefined : CALL_ICONS[entry.status];
    return entry.sql === undefined
      ? { ...shown, ref: { kind: 'detail', connectionId }, icon: icon ?? 'tools', ...MCP_CALL_NODES.call }
      : {
          ...shown,
          ref: { kind: 'query', connectionId, entry: asStatement(entry, entry.sql) },
          icon: icon ?? 'code',
          ...MCP_CALL_NODES.statement,
          command: OPEN_QUERY,
        };
  });
}

/** The call as a statement of the Query History, which its commands take; a refusal is a failure there. */
function asStatement(entry: McpHistoryEntry, sql: string): HistoryEntry {
  return {
    sql,
    seq: entry.seq,
    startedAt: entry.startedAt,
    elapsedMs: entry.elapsedMs,
    status: entry.status === 'refused' ? 'failed' : entry.status,
    ...(entry.rows === undefined ? {} : { rows: entry.rows }),
    ...(entry.partial && { partial: true }),
    ...(entry.error === undefined ? {} : { error: entry.error }),
    ...(entry.cut && { cut: true }),
  };
}

/**
 * The change events of both records for the provider, which reads only the folder that changed again: a run names the
 * connection of the Query History, a tool call that of the MCP Query History. Neither goes through the tree, whose
 * change event would make the SQL editor read the catalog again.
 */
export function recordChanges(records: {
  readonly history: Pick<QueryHistory, 'onDidChange'>;
  readonly mcpHistory: Pick<McpHistory, 'onDidChange'>;
}): (listener: (connectionId: string | undefined, folder?: RecordFolder) => void) => { dispose(): void } {
  return (listener) => {
    const subscriptions = [
      records.history.onDidChange((connectionId) => listener(connectionId)),
      records.mcpHistory.onDidChange((connectionId) => listener(connectionId, 'mcpHistory')),
    ];
    return { dispose: () => subscriptions.forEach((subscription) => subscription.dispose()) };
  };
}
