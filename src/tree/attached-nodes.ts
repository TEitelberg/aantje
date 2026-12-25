import type { AttachedColumn, AttachedDatabase, CatalogReader } from '../catalog/model';
import { inlineCode, markdownText, visibleLine as shown } from '../markdown';
import { userMessageOf } from '../errors';
import type { Logger } from '../log';
import { folderNode } from './nodes';
import type { NodeRef, TreeNode } from './refs';

// The nodes of the databases attached to the shared DuckDB of a DuckDB database without DuckLake (#552). Their context
// values start with `attached.`, so that no menu of the connection's own tables, which acts on its database, shows on
// them. The ids come from the names, a letter for each level, so that siblings cannot collide.

type AttachedRef = Extract<NodeRef, { kind: 'attached' }>;

const segment = (letter: string, name: string): string => `/${letter}${encodeURIComponent(name)}`;

const ATTACHED_TOOLTIP =
  'The other databases attached to the DuckDB of this connection: by a SQL document (`ATTACH`), Copy to Connection or Data Compare. Each SQL editor of the connection sees them until they are detached.';

export function attachedDatabaseNode(parent: TreeNode, database: AttachedDatabase): TreeNode {
  return {
    id: parent.id + segment('d', database.name),
    ref: { kind: 'attached', connectionId: parent.ref.connectionId, database },
    label: shown(database.name),
    description: database.readOnly ? `${database.type} · read-only` : database.type,
    tooltip: [
      `${inlineCode(database.name)} (${markdownText(database.type)})`,
      database.path === null ? undefined : inlineCode(database.path),
    ]
      .filter((line) => line !== undefined)
      .join('\n\n'),
    icon: 'database',
    contextValue: 'attached.database',
    hasChildren: true,
  };
}

export function attachedSchemaNode(parent: TreeNode, ref: AttachedRef, schemaName: string): TreeNode {
  return {
    id: parent.id + segment('s', schemaName),
    ref: { kind: 'attached', connectionId: ref.connectionId, database: ref.database, schemaName },
    label: shown(schemaName),
    tooltip: inlineCode(`${ref.database.name}.${schemaName}`),
    icon: 'symbol-namespace',
    contextValue: 'attached.schema',
    hasChildren: true,
  };
}

export function attachedRelationNode(
  parent: TreeNode,
  ref: AttachedRef,
  relation: NonNullable<AttachedRef['relation']>,
): TreeNode {
  const table = relation.kind === 'table';
  return {
    id: parent.id + segment(table ? 't' : 'v', relation.name),
    ref: { ...ref, relation },
    label: shown(relation.name),
    tooltip: inlineCode(`${ref.database.name}.${ref.schemaName ?? ''}.${relation.name}`),
    icon: table ? 'table' : 'eye',
    contextValue: table ? 'attached.table' : 'attached.view',
    hasChildren: true,
  };
}

export function attachedColumnNode(parent: TreeNode, ref: AttachedRef, column: AttachedColumn): TreeNode {
  return {
    id: parent.id + segment('c', column.name),
    ref: { ...ref, column: column.name },
    label: shown(column.name),
    description: column.nullable ? column.type : `${column.type} NOT NULL`,
    icon: 'symbol-field',
    contextValue: 'attached.column',
    hasChildren: false,
  };
}

/** The folder of the attached databases below a connection, when there are any; a failed read leaves it out. */
export async function attachedFolder(
  reader: CatalogReader,
  node: TreeNode,
  logger: Pick<Logger, 'warn'>,
  name: string,
): Promise<TreeNode[]> {
  try {
    const databases = (await reader.attached?.databases()) ?? [];
    return databases.length > 0
      ? [{ ...folderNode(node, { folder: 'attached', databases }), tooltip: ATTACHED_TOOLTIP }]
      : [];
  } catch (error) {
    logger.warn(`Cannot list the attached databases of "${name}": ${userMessageOf(error)}`);
    return [];
  }
}
