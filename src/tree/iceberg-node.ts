import type { IcebergRow } from '../iceberg/service';
import { folderId } from './nodes';
import type { TreeNode } from './refs';

// The rows of the targets that a lake was synced to (Iceberg), below the connection.

/** What a row of an Iceberg sync shows: the icon is green when the copy has the state of the lake, red when not. */
export function applyIcebergRow(
  node: TreeNode,
  row: Pick<IcebergRow, 'name' | 'color' | 'description' | 'tooltip'>,
): void {
  node.label = row.name;
  node.description = row.description;
  node.tooltip = row.tooltip;
  node.iconColor = row.color === 'green' ? 'charts.green' : row.color === 'red' ? 'charts.red' : undefined;
}

/** The row of a target that the lake was copied to; its click opens the Iceberg report. */
export function icebergNode(parent: TreeNode, row: IcebergRow): TreeNode {
  const node: TreeNode = {
    id: `${folderId(parent.id, 'iceberg')}-${row.targetId}`,
    ref: { kind: 'folder', connectionId: parent.ref.connectionId, folder: 'iceberg', targetId: row.targetId },
    label: row.name,
    icon: 'database',
    logo: 'iceberg-row',
    contextValue: 'folder.iceberg',
    command: { id: 'aantje.showIcebergReport', title: 'Iceberg Report' },
    hasChildren: false,
  };
  applyIcebergRow(node, row);
  return node;
}
