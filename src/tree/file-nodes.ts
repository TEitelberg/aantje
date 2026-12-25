import { fileTypeOf } from '../files/kinds';
import type { FileEntry } from '../files/listing';
import { visibleLine as shown } from '../markdown';
import { fileRootTooltip, fileTooltip } from './format';
import type { FilePlace, TreeNode } from './refs';

// The nodes below Files: a file that DuckDB reads with a table function of its own gets the import scripts. Below a
// DuckDB database without DuckLake they end in `.plain`, so that Create Notebook offers a load into it, not into a lake.
const FILE_NODES = {
  lake: {
    root: { icon: 'root-folder', contextValue: 'fileRoot' },
    folder: { icon: 'folder', contextValue: 'fileFolder' },
    file: { icon: 'file', contextValue: 'file' },
    importable: { icon: 'file', contextValue: 'file.importable' },
    parquet: { icon: 'file', contextValue: 'file.importable.parquet' },
  },
  plain: {
    root: { icon: 'root-folder', contextValue: 'fileRoot.plain' },
    folder: { icon: 'folder', contextValue: 'fileFolder.plain' },
    file: { icon: 'file', contextValue: 'file.plain' },
    importable: { icon: 'file', contextValue: 'file.importable.plain' },
    parquet: { icon: 'file', contextValue: 'file.importable.parquet.plain' },
  },
} as const;

type FileNodes = (typeof FILE_NODES)['lake' | 'plain'];

// A Parquet file can also be inspected.
const fileNodeKind = (name: string, nodes: FileNodes): FileNodes['file' | 'importable' | 'parquet'] => {
  const kind = fileTypeOf(name)?.kind;
  return kind === undefined ? nodes.file : kind === 'parquet' ? nodes.parquet : nodes.importable;
};

/** A root of the Files folder; its label is the path, shown as text. `plain`: below a DuckDB database without DuckLake. */
export function fileRootNode(parent: TreeNode, place: FilePlace, index: number, plain = false): TreeNode {
  return {
    id: `${parent.id}/r${index}`,
    ref: { kind: 'fileFolder', connectionId: parent.ref.connectionId, place },
    label: shown(place.root),
    tooltip: fileRootTooltip(place.root, place.problem),
    ...FILE_NODES[plain ? 'plain' : 'lake'].root,
    hasChildren: true,
  };
}

/**
 * A folder or a file of a level below a root. The name is data of whoever writes to the storage: the label shows it
 * as text, and the id encodes it, so that a folder and a file of the same name (possible on an object store) differ.
 */
export function fileEntryNode(parent: TreeNode, place: FilePlace, entry: FileEntry, plain = false): TreeNode {
  const { connectionId } = parent.ref;
  const nodes = FILE_NODES[plain ? 'plain' : 'lake'];
  const name = encodeURIComponent(entry.name);
  if (entry.folder) {
    return {
      id: `${parent.id}/d${name}`,
      ref: {
        kind: 'fileFolder',
        connectionId,
        place: { root: place.root, path: entry.path, context: place.context },
      },
      label: shown(entry.name),
      tooltip: fileTooltip(entry),
      ...nodes.folder,
      hasChildren: true,
    };
  }
  return {
    id: `${parent.id}/f${name}`,
    ref: { kind: 'file', connectionId, root: place.root, entry },
    // Size and last change are in the tooltip only: after the name they crowd the level.
    label: shown(entry.name),
    tooltip: fileTooltip(entry),
    ...fileNodeKind(entry.name, nodes),
    hasChildren: false,
  };
}
