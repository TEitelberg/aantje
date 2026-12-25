import type {
  AttachedDatabase,
  ColumnInfo,
  MacroInfo,
  PartitioningInfo,
  PlainCatalogFacts,
  SchemaInfo,
  SnapshotId,
  SnapshotInfo,
  SortOrderInfo,
  TableConstraint,
  TableIndex,
  TableInfo,
  TagsInfo,
  ViewInfo,
} from '../catalog/model';
import type { RelationColumn, TableRef } from '../data/types';
import type { FileEntry } from '../files/listing';
import type { FilesContext } from '../files/source';
import type { Favorite, HistoryEntry } from '../sql/history';

/** Payload of a node: everything the commands need to act on it. */
export type NodeRef =
  | { readonly kind: 'connection'; readonly connectionId: string }
  /** A folder of connections (`folder` of their profiles, nested by `/`); it belongs to no connection. */
  | { readonly kind: 'lakeFolder'; readonly connectionId: ''; readonly path: string }
  | { readonly kind: 'schema'; readonly connectionId: string; readonly schema: SchemaInfo }
  | {
      readonly kind: 'table';
      readonly connectionId: string;
      readonly schema: SchemaInfo;
      readonly table: TableInfo;
    }
  | {
      readonly kind: 'view';
      readonly connectionId: string;
      readonly schema: SchemaInfo;
      readonly view: ViewInfo;
    }
  | {
      readonly kind: 'column';
      readonly connectionId: string;
      readonly schema: SchemaInfo;
      readonly table: TableInfo;
      readonly column: ColumnInfo;
      /** Names from the top-level column down to this column, e.g. `['customer', 'name']`. */
      readonly path: readonly string[];
      /** A list element or map key/value: it has no name to create, rename or drop. */
      readonly member?: true;
    }
  | {
      readonly kind: 'viewColumn';
      readonly connectionId: string;
      readonly schema: SchemaInfo;
      readonly view: ViewInfo;
      readonly column: RelationColumn;
    }
  | ({ readonly kind: 'folder'; readonly connectionId: string } & FolderRef)
  | {
      readonly kind: 'macro';
      readonly connectionId: string;
      readonly schema: SchemaInfo;
      readonly macro: MacroInfo;
    }
  | { readonly kind: 'snapshot'; readonly connectionId: string; readonly snapshot: SnapshotInfo }
  /** A leaf that shows a fact; only a table change (`change`) has a command. */
  | {
      readonly kind: 'detail';
      readonly connectionId: string;
      readonly change?: ChangedTable;
      /** An index of a table of a DuckDB database without DuckLake, which has scripts (#553). */
      readonly index?: IndexRef;
    }
  /**
   * A statement of the Query History; a favourite has `favorite`, which is also its `entry`. A tool call of the MCP Query
   * History with a statement is one too, so that it has the commands of a statement.
   */
  | {
      readonly kind: 'query';
      readonly connectionId: string;
      readonly entry: HistoryEntry;
      readonly favorite?: Favorite;
    }
  /** A root of the Files folder or a folder below it. */
  | { readonly kind: 'fileFolder'; readonly connectionId: string; readonly place: FilePlace }
  /** A file below a root of the Files folder. */
  | {
      readonly kind: 'file';
      readonly connectionId: string;
      readonly root: string;
      readonly entry: FileEntry;
    }
  | { readonly kind: 'message'; readonly connectionId: string; readonly text: string }
  /**
   * A database attached to the shared DuckDB of a DuckDB database without DuckLake, or a schema, table, view or column of
   * it (#552): each level names its catalog, since its names do not belong to the connection's database.
   */
  | {
      readonly kind: 'attached';
      readonly connectionId: string;
      readonly database: AttachedDatabase;
      readonly schemaName?: string;
      readonly relation?: { readonly kind: 'table' | 'view'; readonly name: string };
      readonly column?: string;
    }
  /** A node of an optional module (#173): `data` is the module's own and read only by it. */
  | {
      readonly kind: 'module';
      readonly connectionId: string;
      readonly module: string;
      readonly data?: unknown;
    };

/** A folder of the Files folder: the root it belongs to, its own path, and what the folder shares. */
export interface FilePlace {
  readonly root: string;
  /** The directory: `root` itself or a folder below it, ending in `/` (on a disk, in its separator). */
  readonly path: string;
  readonly context: FilesContext;
  /** Why the root is not listed with this connection; roots only. */
  readonly problem?: string;
}

/** An index with the table it belongs to. */
export interface IndexRef {
  readonly schema: SchemaInfo;
  readonly table: TableInfo;
  readonly index: TableIndex;
}

/** A table a snapshot changed, as it is at that snapshot. */
export interface ChangedTable {
  readonly snapshot: SnapshotId;
  readonly table: TableRef;
}

/**
 * What a folder groups; it carries what was read to show it, so only `snapshots` needs a query on expansion.
 * `queryHistory` and its `favorites` read aantje's own record of the statements it ran, not the catalog, and so does
 * `mcpHistory` of the tool calls of its MCP server; `files` lists the storage of the lake.
 */
export type FolderRef =
  | { readonly folder: 'tables'; readonly schema: SchemaInfo; readonly tables: readonly TableInfo[] }
  | { readonly folder: 'views'; readonly schema: SchemaInfo; readonly views: readonly ViewInfo[] }
  | { readonly folder: 'macros'; readonly schema: SchemaInfo; readonly macros: readonly MacroInfo[] }
  | {
      readonly folder: 'columns';
      readonly schema: SchemaInfo;
      readonly table: TableInfo;
      readonly columns: readonly ColumnInfo[];
    }
  | { readonly folder: 'viewColumns'; readonly schema: SchemaInfo; readonly view: ViewInfo }
  | {
      readonly folder: 'partitioning';
      readonly schema: SchemaInfo;
      readonly table: TableInfo;
      readonly partitioning: PartitioningInfo;
    }
  | {
      readonly folder: 'sortOrder';
      readonly schema: SchemaInfo;
      readonly table: TableInfo;
      readonly sortOrder: SortOrderInfo;
    }
  /** The keys and checks of a table of a DuckDB database without DuckLake (#553). */
  | {
      readonly folder: 'constraints';
      readonly schema: SchemaInfo;
      readonly table: TableInfo;
      readonly constraints: readonly TableConstraint[];
    }
  /** The indexes of a table of a DuckDB database without DuckLake (#553). */
  | {
      readonly folder: 'indexes';
      readonly schema: SchemaInfo;
      readonly table: TableInfo;
      readonly indexes: readonly TableIndex[];
    }
  | { readonly folder: 'statistics'; readonly schema: SchemaInfo; readonly table: TableInfo }
  | { readonly folder: 'history'; readonly schema: SchemaInfo; readonly table: TableInfo }
  | {
      readonly folder: 'tags';
      readonly schema: SchemaInfo;
      readonly table: TableInfo;
      readonly tags: TagsInfo;
    }
  | {
      readonly folder: 'snapshots';
      readonly total?: number;
      /** How many of the newest snapshots it lists, or `all` after Show All Snapshots. */
      readonly limit: number | 'all';
    }
  | { readonly folder: 'queryHistory' }
  /** The favourites of the Query History, its first child while there are any. */
  | { readonly folder: 'favorites' }
  /** The tool calls of aantje's MCP server that named the connection (#510). */
  | { readonly folder: 'mcpHistory' }
  /** A target that the lake was copied to: the row shows whether the copy has the state of the lake; a click opens its report. */
  | { readonly folder: 'iceberg'; readonly targetId: string }
  | { readonly folder: 'files' }
  /** The other databases attached to the shared DuckDB of a DuckDB database without DuckLake (#552). */
  | { readonly folder: 'attached'; readonly databases: readonly AttachedDatabase[] };

/** A node of the explorer; connection nodes update in place because VS Code matches change events by identity. */
export interface TreeNode {
  /** Unique in the tree and stable across refreshes, so VS Code keeps the expansion state. */
  readonly id: string;
  readonly ref: NodeRef;
  label: string;
  description?: string;
  /** Markdown. */
  tooltip?: string;
  /** Codicon id, e.g. `table`. */
  icon: string;
  /** Theme colour id for the icon, e.g. `charts.green`; on a row with a logo, the variant of the logo. */
  iconColor?: string;
  /** Theme colour id for the label, e.g. `charts.red` of the environment of a connection; drawn by a file decoration. */
  labelColor?: string;
  /**
   * A logo of `media/` (`media/<logo>-<variant>-<theme>.svg`, for example `iceberg-row`, or `module/<name>` of an optional module) instead of the
   * codicon, which stays for a tree that has no `media/`.
   */
  logo?: string;
  /** Matches the `viewItem` conditions of the menus in package.json. */
  contextValue: string;
  /** Runs on click; receives the node. */
  command?: { readonly id: string; readonly title: string };
  hasChildren: boolean;
  /** Shown expanded the first time; VS Code keeps what the user does with it afterwards. */
  expanded?: boolean;
}

export interface ConnectionState {
  readonly status: 'disconnected' | 'connecting' | 'connected' | 'error';
  /** Set while connected. */
  readonly specVersion?: string;
  /** Newest snapshot at the last connect or refresh; set while connected. */
  readonly latestSnapshot?: SnapshotId;
  /** A pinned id, or `latest` for `latestSnapshot`. */
  readonly snapshot: SnapshotId | 'latest';
  /** Set in the `error` status. */
  readonly error?: string;
  /** Set while connected to a DuckDB database without DuckLake (#512), which has no snapshots. */
  readonly plain?: PlainCatalogFacts;
}

/** Something the user must see on a connection in any status, such as a delete of its lake that did not finish. */
export interface ConnectionNotice {
  /** Plain text before the description. */
  readonly label: string;
  /** Markdown for the tooltip. */
  readonly tooltip: string;
}
