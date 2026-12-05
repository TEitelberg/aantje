import type { ConnectionKind } from '../connections/profile';
import type { TreeNode } from '../tree/refs';

// The stand-in of the optional modules in the explorer (#173): they show nothing. A module that brings objects of its own,
// such as the tables of another catalog, shows folders below a connected connection and the levels below them; the
// explorer reads them lazily like every other level and caches them until a refresh.

/** The connection that a module is asked about. */
export interface TreeConnection {
  readonly id: string;
  readonly name: string;
  /** `module` for a connection of a module of its own (#185), which has no lake. */
  readonly kind: ConnectionKind | 'module';
}

/** A mark of a module on a table of the lake (OptionalTree.tableMarks). */
export interface TableMark {
  /** A word of small letters, at the end of the context value of the table. */
  readonly word: string;
  /** A line for the tooltip of the table. */
  readonly line: string;
}

/** What the optional modules give the explorer. */
export interface OptionalTree {
  /** The folders to show below a connected connection, after its own; `parent` is the node of the connection. */
  folders(parent: TreeNode, connection: TreeConnection): Promise<readonly TreeNode[]>;
  /**
   * The roots of the connections of the modules of their own (#185), after the DuckLake connections; their nodes are of
   * the kind `module`, and their levels come from `children` with a connection of kind `module`.
   */
  roots?(): readonly TreeNode[];
  /** The children of a node of a module (a node of the kind `module`). */
  children(node: TreeNode, connection: TreeConnection): Promise<readonly TreeNode[]>;
  /** Tells when what a module shows below a connection changed: the explorer reads that connection's levels again. */
  onDidChange(listener: (connectionId: string) => void): { dispose(): void };
  /**
   * What a module has of a table of the lake, from what it already knows (it reads nothing here): a line for the tooltip
   * of the table, which also marks its context value with `.linked`, so that a menu of the module can match the table.
   * Undefined for a table that the module has nothing of.
   */
  tableLine?(connectionId: string, schema: string, table: string): string | undefined;
  /**
   * The marks of a module on a table of the lake, from what it already knows (it reads nothing here): each a word that the
   * explorer puts at the end of the context value of the table (`table.gated`), after `.linked`, so that a menu of the
   * module can match the table, and a line for its tooltip. Unlike `tableLine` a mark does not make the table linked. The
   * menus of the core accept every mark that a module uses (`(\\.gated)?`).
   */
  tableMarks?(connectionId: string, schema: string, table: string): readonly TableMark[];
  /**
   * Whether the table of the lake is to stand out, from what the module already knows (it reads nothing here): what it
   * has of the table may no longer fit it. The explorer colours the icon of the table; the line of `tableLine` says why.
   */
  tableWarns?(connectionId: string, schema: string, table: string): boolean;
  /**
   * Sets the look of one of the module's own nodes anew from what the module knows now (it reads nothing here): the
   * colour of its icon and its tooltip. True when the node changed; the explorer then shows it anew. Asked together with
   * the tables, so that a module shows a new state without the levels being read again.
   */
  restyle?(node: TreeNode): boolean;
  /**
   * Tells when the lines of the tables of a connection, or the look of the module's nodes there, changed: the explorer
   * shows them anew, without reading the lake.
   */
  onDidChangeTables?(listener: (connectionId: string) => void): { dispose(): void };
}

export const optionalTree: OptionalTree = {
  folders: () => Promise.resolve([]),
  children: () => Promise.resolve([]),
  onDidChange: () => ({ dispose: () => undefined }),
};
