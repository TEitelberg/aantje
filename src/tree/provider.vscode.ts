import * as vscode from 'vscode';
import { isEnvironmentColor } from '../connections/environment';
import { ConnectionFolders } from './connection-folders';
import type { PlacedConnection } from './connection-folders';
import type { RecordFolder } from './histories';
import type { CatalogTree } from './model';
import type { TreeNode } from './refs';

/**
 * The scheme of the rows with a coloured label (`labelColor`, the environment of a connection): the colour is the query
 * of the URI, and a file decoration draws it on the label. A URI of the scheme with another colour gets none.
 */
const COLOURED = 'aantje-label';

/**
 * The variant of a logo for the colour of its row: the logo of `media/` is drawn in the colour of the theme's
 * `charts.green`, `charts.red` or `charts.orange`, or neutral while it has none
 * (`media/<logo>-<variant>-<light|dark>.svg`). A file has one colour; a theme colour cannot reach it, so each variant has
 * the default colours of the light and dark themes. A logo has the variants that its rows use.
 */
const LOGO_VARIANTS: Readonly<Record<string, string>> = {
  'charts.green': 'green',
  'charts.red': 'red',
  'charts.orange': 'orange',
};

/** Maps the tree model to VS Code tree items; the model makes all decisions. */
export class CatalogTreeProvider implements vscode.TreeDataProvider<TreeNode>, vscode.Disposable {
  private readonly changed = new vscode.EventEmitter<TreeNode | undefined>();
  private readonly subscriptions: { dispose(): void }[];
  private readonly folders: ConnectionFolders | undefined;

  readonly onDidChangeTreeData = this.changed.event;

  constructor(
    private readonly tree: CatalogTree,
    /**
     * Tells when the Query History of a connection changed, or the record that `folder` names (the MCP Query History):
     * only that folder is read again, not the catalog.
     */
    onDidChangeHistory?: (listener: (connectionId: string | undefined, folder?: RecordFolder) => void) => {
      dispose(): void;
    },
    /** The folder of the extension, for the logos of `media/`; without it a row shows its codicon. */
    private readonly extensionUri?: vscode.Uri,
    /** The connections with their folders (#511); without them every connection is at the top level. */
    placed?: () => readonly PlacedConnection[],
  ) {
    this.folders = placed && new ConnectionFolders(placed);
    this.subscriptions = [
      tree.onDidChange((node) => this.changed.fire(node)),
      ...(onDidChangeHistory
        ? [
            onDidChangeHistory((connectionId, folder) => {
              const node =
                connectionId === undefined ? undefined : tree.queryHistoryFolder(connectionId, folder);
              if (node) this.changed.fire(node);
            }),
          ]
        : []),
      vscode.window.registerFileDecorationProvider({
        provideFileDecoration: (uri) =>
          uri.scheme === COLOURED && isEnvironmentColor(uri.query)
            ? new vscode.FileDecoration(undefined, undefined, new vscode.ThemeColor(uri.query))
            : undefined,
      }),
    ];
  }

  getTreeItem(node: TreeNode): vscode.TreeItem {
    const item = new vscode.TreeItem(
      node.label,
      node.hasChildren
        ? node.expanded === true
          ? vscode.TreeItemCollapsibleState.Expanded
          : vscode.TreeItemCollapsibleState.Collapsed
        : vscode.TreeItemCollapsibleState.None,
    );
    item.id = node.id;
    item.description = node.description;
    item.tooltip = node.tooltip === undefined ? undefined : new vscode.MarkdownString(node.tooltip);
    const base = this.extensionUri;
    if (node.logo !== undefined && base !== undefined) {
      const variant = (node.iconColor === undefined ? undefined : LOGO_VARIANTS[node.iconColor]) ?? 'plain';
      const file = (theme: string): vscode.Uri =>
        vscode.Uri.joinPath(base, 'media', `${node.logo}-${variant}-${theme}.svg`);
      item.iconPath = { light: file('light'), dark: file('dark') };
    } else {
      item.iconPath = new vscode.ThemeIcon(
        node.icon,
        node.iconColor === undefined ? undefined : new vscode.ThemeColor(node.iconColor),
      );
    }
    if (node.labelColor !== undefined) {
      item.resourceUri = vscode.Uri.from({ scheme: COLOURED, path: `/${node.id}`, query: node.labelColor });
    }
    item.contextValue = node.contextValue;
    if (node.command) {
      item.command = { command: node.command.id, title: node.command.title, arguments: [node] };
    }
    return item;
  }

  getChildren(node?: TreeNode): TreeNode[] | Thenable<TreeNode[]> {
    const { folders } = this;
    if (!node) return folders ? folders.top(this.tree.roots()) : this.tree.roots();
    return node.ref.kind === 'lakeFolder'
      ? (folders?.children(node, this.tree.roots()) ?? [])
      : this.tree.children(node);
  }

  getParent(node: TreeNode): TreeNode | undefined {
    return this.tree.parent(node) ?? this.folders?.parent(node);
  }

  dispose(): void {
    for (const subscription of this.subscriptions) subscription.dispose();
    this.changed.dispose();
  }
}
