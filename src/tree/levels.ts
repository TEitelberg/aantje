import { isMaintenanceAction } from '../catalog/changes';
import type { CatalogReader, SchemaInfo, SnapshotId, ViewInfo } from '../catalog/model';
import type { RelationColumn } from '../data/types';
import { visibleLine as shown } from '../markdown';
import {
  attachedColumnNode,
  attachedDatabaseNode,
  attachedRelationNode,
  attachedSchemaNode,
} from './attached-nodes';
import { byName } from '../order';
import { filterDescription, folderFilter, ownFilter } from './filter';
import type { FilteredFolder, Filters } from './filter';
import {
  changeDetail,
  columnTagDetail,
  constraintDetail,
  indexDetail,
  partitionDetail,
  sortDetail,
  tableTagDetail,
} from './format';
import type { TreeDetail } from './format';
import {
  columnNode,
  detailNode,
  folderNode,
  indexNode,
  macroNode,
  messageNode,
  schemaNode,
  snapshotNode,
  tableNode,
  viewColumnNode,
  viewNode,
} from './nodes';
import type { NodeFlavor } from './nodes';
import type { FolderRef, NodeRef, TreeNode } from './refs';

// The levels below a connection, read from its catalog; pure but for the reads. The model caches them.

/** The columns of a view as DuckDB resolves them. */
export type ViewReader = (
  schema: SchemaInfo,
  view: ViewInfo,
  snapshot: SnapshotId,
) => Promise<readonly RelationColumn[]>;

/** What the levels of one connection are read with. */
export interface LevelSource {
  readonly reader: CatalogReader;
  /** The snapshot that the tree shows. */
  readonly snapshot: SnapshotId;
  /** Without it a view has no children. */
  readonly columnsOfView: ViewReader | undefined;
  /** An Azure DuckLake or a DuckDB database without DuckLake: its tables and views get context values of their own. */
  readonly flavor: NodeFlavor;
  /** The filters of the connection by name; none when empty. */
  readonly filters: Filters;
  /** The children of a node of an optional module (#173). */
  readonly module: (node: TreeNode) => Promise<readonly TreeNode[]>;
}

/** The command of the message that a filter matches nothing: it clears the filter. */
export const CLEAR_FILTER = { id: 'aantje.clearTreeFilter', title: 'Clear Filter' } as const;

/** The children of a node below the connection level. */
export async function readBelow(source: LevelSource, node: TreeNode): Promise<TreeNode[]> {
  const { reader, snapshot, columnsOfView } = source;
  const { ref } = node;
  switch (ref.kind) {
    case 'schema': {
      const { schema } = ref;
      const [tables, views, macros] = await Promise.all([
        reader.tables(schema.id, snapshot),
        reader.views(schema.id, snapshot),
        reader.macros(schema.id, snapshot),
      ]);
      // Folders show even when empty, so every schema looks the same.
      return [
        folderNode(node, { folder: 'tables', schema, tables: tables.toSorted(byName) }),
        folderNode(node, { folder: 'views', schema, views: views.toSorted(byName) }),
        folderNode(node, { folder: 'macros', schema, macros: macros.toSorted(byName) }),
      ].map((folder) => withFilter(folder, ownFilter(source.filters, folder.ref)));
    }
    case 'folder':
      return readFolder(source, node, ref);
    case 'table':
      // A database has no statistics, history, partitioning, sort order or tags of a lake (#512), but keys and
      // indexes (#553).
      return source.flavor === 'plain'
        ? readDatabaseTable(reader, snapshot, node, ref)
        : readTable(reader, snapshot, node, ref);
    case 'snapshot':
      return readSnapshot(reader, node, ref);
    case 'column':
      return ref.column.children.map((column) =>
        columnNode(node, ref.schema, ref.table, column, [...ref.path, column.name]),
      );
    case 'view':
      return columnsOfView
        ? [folderNode(node, { folder: 'viewColumns', schema: ref.schema, view: ref.view })]
        : [];
    case 'module':
      return [...(await source.module(node))];
    case 'attached':
      return readAttached(reader, node, ref);
    case 'connection':
    case 'lakeFolder':
    case 'viewColumn':
    case 'macro':
    case 'detail':
    case 'query':
    case 'message':
    case 'fileFolder':
    case 'file':
      return [];
  }
}

async function readTable(
  reader: CatalogReader,
  snapshot: SnapshotId,
  node: TreeNode,
  { schema, table }: Extract<NodeRef, { kind: 'table' }>,
): Promise<TreeNode[]> {
  // Partitioning and tags name their columns from this one read.
  const read = reader.columns(table.id, snapshot);
  const [columns, partitioning, sortOrder, tags] = await Promise.all([
    read,
    read.then((columnTree) => reader.partitioning(table.id, snapshot, columnTree)),
    reader.sortOrder(table.id, snapshot),
    read.then((columnTree) => reader.tags(table.id, snapshot, columnTree)),
  ]);
  return [
    folderNode(node, { folder: 'statistics', schema, table }),
    folderNode(node, { folder: 'history', schema, table }),
    folderNode(node, { folder: 'columns', schema, table, columns }),
    ...(partitioning ? [folderNode(node, { folder: 'partitioning', schema, table, partitioning })] : []),
    ...(sortOrder ? [folderNode(node, { folder: 'sortOrder', schema, table, sortOrder })] : []),
    ...(tags.table.length + tags.columns.length > 0
      ? [folderNode(node, { folder: 'tags', schema, table, tags })]
      : []),
  ];
}

// The columns of a table of a DuckDB database without DuckLake, and its constraints and indexes when it has any.
async function readDatabaseTable(
  reader: CatalogReader,
  snapshot: SnapshotId,
  node: TreeNode,
  { schema, table }: Extract<NodeRef, { kind: 'table' }>,
): Promise<TreeNode[]> {
  const [columns, keys] = await Promise.all([
    reader.columns(table.id, snapshot),
    reader.tableKeys?.(schema.name, table.name) ?? { constraints: [], indexes: [] },
  ]);
  return [
    folderNode(node, { folder: 'columns', schema, table, columns }),
    ...(keys.constraints.length > 0
      ? [folderNode(node, { folder: 'constraints', schema, table, constraints: keys.constraints })]
      : []),
    ...(keys.indexes.length > 0
      ? [folderNode(node, { folder: 'indexes', schema, table, indexes: keys.indexes })]
      : []),
  ];
}

// A change of a table's rows or structure links to the table at the snapshot; maintenance only moves files.
async function readSnapshot(
  reader: CatalogReader,
  node: TreeNode,
  { snapshot }: Extract<NodeRef, { kind: 'snapshot' }>,
): Promise<TreeNode[]> {
  const changes = await reader.snapshotChanges(snapshot.id);
  if (changes.length === 0) return [messageNode(node, 'No recorded changes.', 'info')];
  return changes.map((change, index) => {
    const table =
      change.object === 'table' &&
      !isMaintenanceAction(change.action) &&
      change.schemaName !== null &&
      change.name !== null
        ? { snapshot: snapshot.id, table: { schema: change.schemaName, table: change.name } }
        : undefined;
    return detailNode(node, `c${index}`, changeDetail(change), table);
  });
}

/** A node with a filter of its own shows it in its description and with a filter icon. */
/** The schemas of a connection by name, each with its own filter; `plain`: those of a DuckDB database without DuckLake. */
export function schemaNodes(node: TreeNode, schemas: readonly SchemaInfo[], filters: Filters, plain = false) {
  return schemas
    .toSorted(byName)
    .map((schema) => schemaNode(node, schema, plain))
    .map((schema) => withFilter(schema, ownFilter(filters, schema.ref)));
}

export function withFilter(node: TreeNode, filter: string | undefined): TreeNode {
  return filter === undefined
    ? node
    : { ...node, description: shown(filterDescription(filter)), icon: 'filter' };
}

/** The objects of a folder that its filter lets through, or the message that there are none or none match. */
function objectsOf<T extends { readonly name: string }>(
  { filters }: LevelSource,
  node: TreeNode,
  {
    schemaId,
    folder,
    objects,
    none,
  }: {
    readonly schemaId: number;
    readonly folder: FilteredFolder;
    readonly objects: readonly T[];
    readonly none: string;
  },
  toNode: (object: T) => TreeNode,
): TreeNode[] {
  if (objects.length === 0) return [messageNode(node, none, 'info')];
  const filter = folderFilter(filters, schemaId, folder);
  const shownObjects = filter ? objects.filter(({ name }) => filter.matches(name)) : objects;
  return shownObjects.length > 0
    ? shownObjects.map(toNode)
    : [messageNode(node, `No objects match "${filter?.text ?? ''}".`, 'info', CLEAR_FILTER)];
}

async function readFolder(
  source: LevelSource,
  node: TreeNode,
  ref: Extract<NodeRef, { kind: 'folder' }>,
): Promise<TreeNode[]> {
  const { reader, snapshot, columnsOfView, flavor } = source;
  switch (ref.folder) {
    case 'tables':
      return objectsOf(
        source,
        node,
        { schemaId: ref.schema.id, folder: 'tables', objects: ref.tables, none: 'No tables.' },
        (table) => tableNode(node, ref.schema, table, flavor),
      );
    case 'views':
      return objectsOf(
        source,
        node,
        { schemaId: ref.schema.id, folder: 'views', objects: ref.views, none: 'No views.' },
        (view) => viewNode(node, ref.schema, view, columnsOfView !== undefined, flavor),
      );
    case 'macros':
      return objectsOf(
        source,
        node,
        { schemaId: ref.schema.id, folder: 'macros', objects: ref.macros, none: 'No macros.' },
        (macro) => macroNode(node, ref.schema, macro),
      );
    case 'columns':
      return ref.columns.map((column) => columnNode(node, ref.schema, ref.table, column, [column.name]));
    case 'viewColumns': {
      if (!columnsOfView) {
        return [];
      }
      const columns = await columnsOfView(ref.schema, ref.view, snapshot);
      return columns.map((column, index) => viewColumnNode(node, ref.schema, ref.view, column, index));
    }
    case 'statistics':
    case 'history':
    case 'queryHistory':
    case 'favorites':
    case 'mcpHistory':
    case 'files':
    case 'iceberg':
      return [];
    case 'snapshots':
      return (await reader.snapshots(ref.limit === 'all' ? undefined : ref.limit)).map((entry) =>
        snapshotNode(node, entry),
      );
    case 'attached':
      return ref.databases.map((database) => attachedDatabaseNode(node, database));
    default:
      return tableDetails(node, ref);
  }
}

/** Below an attached database (#552): its schemas, their tables and views, and their columns as DuckDB keeps them. */
async function readAttached(
  reader: CatalogReader,
  node: TreeNode,
  ref: Extract<NodeRef, { kind: 'attached' }>,
): Promise<TreeNode[]> {
  const { attached } = reader;
  const { database, schemaName, relation } = ref;
  if (!attached || ref.column !== undefined) return [];
  if (schemaName === undefined) {
    const schemas = await attached.schemas(database.name);
    return schemas.length > 0
      ? schemas.map((schema) => attachedSchemaNode(node, ref, schema.name))
      : [messageNode(node, 'No schemas.', 'info')];
  }
  if (relation === undefined) {
    const schema = (await attached.schemas(database.name)).find(({ name }) => name === schemaName);
    const relations = [
      ...(schema?.tables ?? []).map((name) => ({ kind: 'table' as const, name })),
      ...(schema?.views ?? []).map((name) => ({ kind: 'view' as const, name })),
    ];
    return relations.length > 0
      ? relations.map((entry) => attachedRelationNode(node, ref, entry))
      : [messageNode(node, 'No tables or views.', 'info')];
  }
  return (await attached.columns(database.name, schemaName, relation.name)).map((column) =>
    attachedColumnNode(node, ref, column),
  );
}

/** The facts of a table that its folders list: its layout and tags on a lake, its keys and indexes on a database. */
function tableDetails(
  node: TreeNode,
  ref: Extract<FolderRef, { folder: 'partitioning' | 'sortOrder' | 'tags' | 'constraints' | 'indexes' }>,
): TreeNode[] {
  const details = (prefix: string, list: readonly TreeDetail[]): TreeNode[] =>
    list.map((detail, index) => detailNode(node, `${prefix}${index}`, detail));
  const { schema, table } = ref;
  switch (ref.folder) {
    case 'partitioning':
      return details(
        'p',
        ref.partitioning.columns.map((column) => partitionDetail(schema, table, column)),
      );
    case 'sortOrder':
      return details(
        'e',
        ref.sortOrder.expressions.map((sort) => sortDetail(schema, table, sort)),
      );
    case 'tags':
      return details('k', [
        ...ref.tags.table.map((tag) => tableTagDetail(schema, table, tag)),
        ...ref.tags.columns.map((tag) => columnTagDetail(schema, table, tag)),
      ]);
    case 'constraints':
      return details(
        'k',
        ref.constraints.map((constraint) => constraintDetail(schema, table, constraint)),
      );
    case 'indexes':
      return ref.indexes.map((index, at) =>
        indexNode(node, `i${at}`, indexDetail(schema, table, index), { schema, table, index }),
      );
  }
}
