import { byFolder, parentFolder } from '../connections/folder';
import { lakeFolderNode } from './nodes';
import type { TreeNode } from './refs';

/** What the folders need of a connection: its id and the folder of its profile. */
export interface PlacedConnection {
  readonly id: string;
  readonly folder?: string;
}

/**
 * The folders of the connections in the explorer (#511): at each level the folders by name, then the connections in the
 * order of the setting; the roots of the optional modules stay after the lakes at the top level. The tree model keeps
 * every connection as a root (`CatalogTree.roots()`), so that commands find a connection by its id; only the view puts
 * them into their folders. A folder exists while a connection is in it or below it.
 */
export class ConnectionFolders {
  // One node per path, so that VS Code gets the same object for the same folder, also when it asks for the parent.
  private readonly nodes = new Map<string, TreeNode>();

  constructor(private readonly placed: () => readonly PlacedConnection[]) {}

  /** The top level of the view, from the roots of the tree model. */
  top(roots: readonly TreeNode[]): TreeNode[] {
    return this.level('', roots);
  }

  /** The level below a folder; nothing below any other node. */
  children(folder: TreeNode, roots: readonly TreeNode[]): TreeNode[] {
    return folder.ref.kind === 'lakeFolder' ? this.level(folder.ref.path, roots) : [];
  }

  /** The folder that holds a connection or a folder, so that reveal finds its way up; undefined at the top level. */
  parent(node: TreeNode): TreeNode | undefined {
    const { ref } = node;
    const path =
      ref.kind === 'lakeFolder'
        ? parentFolder(ref.path)
        : ref.kind === 'connection'
          ? (this.placed().find(({ id }) => id === ref.connectionId)?.folder ?? '')
          : '';
    return path === '' ? undefined : this.node(path);
  }

  private level(path: string, roots: readonly TreeNode[]): TreeNode[] {
    const folders = new Map(this.placed().map(({ id, folder }) => [id, folder ?? '']));
    const below = new Set<string>();
    for (const folder of folders.values()) {
      const child = childOf(path, folder);
      if (child !== undefined) below.add(child);
    }
    const connections = roots.filter(
      ({ ref }) => ref.kind === 'connection' && (folders.get(ref.connectionId) ?? '') === path,
    );
    return [
      ...[...below].toSorted(byFolder).map((child) => this.node(child)),
      ...connections,
      ...(path === '' ? roots.filter(({ ref }) => ref.kind !== 'connection') : []),
    ];
  }

  private node(path: string): TreeNode {
    let node = this.nodes.get(path);
    if (node === undefined) {
      node = lakeFolderNode(path);
      this.nodes.set(path, node);
    }
    return node;
  }
}

/** The folder right below `path` on the way to `folder` (`Customers` below the top for `Customers/Contoso`). */
function childOf(path: string, folder: string): string | undefined {
  const prefix = path === '' ? '' : `${path}/`;
  if (folder === path || !folder.startsWith(prefix)) return undefined;
  const rest = folder.slice(prefix.length);
  const slash = rest.indexOf('/');
  return `${prefix}${slash < 0 ? rest : rest.slice(0, slash)}`;
}
