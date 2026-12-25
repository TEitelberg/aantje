import type { CatalogInfo, CatalogReader, SchemaInfo, SnapshotId, ViewInfo } from '../catalog/model';
import type { OpenedCatalog } from '../catalog/open';
import { isAzureLake, openingSignature } from '../connections/profile';
import type { ConnectionProfile } from '../connections/profile';
import type { RelationColumn } from '../data/types';
import { isAantjeError, isAborted, userMessageOf } from '../errors';
import type { FilesPort } from '../files/source';
import { silentLogger } from '../log';
import { limiter } from '../limiter';
import type { Logger } from '../log';
import type { IcebergRow } from '../iceberg/service';
import type { McpHistory } from '../mcp/history';
import { connectionOf } from '../optional/context';
import { optionalTree } from '../optional/tree';
import type { OptionalTree } from '../optional/tree';
import type { QueryHistory } from '../sql/history';
import { listsFiles, readFiles } from './files';
import { historyChildren, historyFolders } from './histories';
import type { RecordFolder } from './histories';
import { ModuleLevels } from './modules';
import { filterDescription, ownFilter } from './filter';
import type { Filters, TreeFilters } from './filter';
import { attachedFolder } from './attached-nodes';
import { applyIcebergRow, icebergNode } from './iceberg-node';
import { readBelow, schemaNodes } from './levels';
import type { ViewReader } from './levels';
import {
  connectionNodeId,
  connectionPresentation,
  folderId,
  folderNode,
  decorateTableNode,
  messageNode,
  snapshotLimitOf,
} from './nodes';
import type { ConnectionNotice, ConnectionState, TreeNode } from './refs';

export interface CatalogTreeDeps {
  /** Connections in display order, read on every `roots()`; ids must be unique. */
  profiles(): readonly ConnectionProfile[];
  /** A catalog that passed its check, with what the check read; the tree closes the reader. */
  open(profile: ConnectionProfile): Promise<OpenedCatalog>;
  /** After Disconnect closed the reader: what the connection holds besides it (the DuckDB of a `plain` one) is let go. */
  disconnected?: (connectionId: string) => Promise<void>;
  /** View columns as DuckDB resolves them (runs the view SQL); a rejection becomes a message node, retried after refresh. */
  viewColumns?: (
    connectionId: string,
    schema: SchemaInfo,
    view: ViewInfo,
    snapshot: SnapshotId,
    signal: AbortSignal,
  ) => Promise<readonly RelationColumn[]>;
  /** The statements the SQL editor ran and the favourites; without it, a connection has no folder Query History. */
  queryHistory?: Pick<QueryHistory, 'shown' | 'entries' | 'favorites'>;
  /** The tool calls of the MCP server; without it, a connection has no folder MCP Query History. */
  mcpHistory?: Pick<McpHistory, 'shown' | 'entries'>;
  /** The storage of the lake; without it, a connection has no folder Files. A Quack connection never has one. */
  files?: FilesPort;
  /** The copies of a lake to Iceberg: their rows, the lines for the tooltips of copied tables, and the check that updates them. */
  iceberg?: {
    rows(connectionId: string): readonly IcebergRow[];
    tableLines(connectionId: string, schema: string, table: string): readonly string[];
    /** `Iceberg: 3 behind` while the lake changed a synced table after the sync; undefined otherwise. */
    tableHint?(connectionId: string, schema: string, table: string): string | undefined;
    check(connectionId: string): Promise<void>;
    /** Tells when the rows or the state of a connection's copies changed. */
    onDidChange(listener: (connectionId: string) => void): { dispose(): void };
  };
  /** The filters by name per connection; without it, nothing is filtered. */
  filters?: Pick<TreeFilters, 'of'>;
  /** How many of the newest snapshots the Snapshots folder lists (the setting), read when a connection is read. */
  snapshotLimit?: () => number;
  /** What the optional modules show in the tree (#173); the stand-in shows nothing. */
  optional?: OptionalTree;
  /** What a connection must show in any status (a delete of its lake that did not finish), and when that changes. */
  notices?: {
    of(connectionId: string): ConnectionNotice | undefined;
    onDidChange(listener: (connectionId: string) => void): { dispose(): void };
  };
  logger?: Logger;
}

// Every resolved view starts a DuckDB instance; cap parallel reads.
const MAX_VIEW_READS = 3;

type Phase =
  | { readonly status: 'disconnected'; readonly autoConnect: boolean }
  | { readonly status: 'connecting' }
  | { readonly status: 'connected'; readonly reader: CatalogReader; readonly info: CatalogInfo }
  | { readonly status: 'error'; readonly error: string };

interface Cache {
  readonly children: Map<string, Promise<TreeNode[]>>;
  readonly parents: Map<string, TreeNode>;
  // Nodes of an earlier cache must not be read into this one.
  readonly nodes: Map<string, TreeNode>;
  readonly stale: AbortController;
}

interface Connection {
  profile: ConnectionProfile;
  readonly node: TreeNode;
  phase: Phase;
  snapshot: SnapshotId | 'latest';
  // Show All Snapshots: the Snapshots folder lists every snapshot until a refresh or a disconnect.
  allSnapshots: boolean;
  // Shared by all callers, so a catalog is never opened twice.
  opening?: Promise<void>;
  // What the last attempt to open the catalog opened with (`openingSignature`): a connection that was edited while it ran
  // is not what the attempt opened (#426).
  attempted?: string;
  // Replaced, not cleared, so that late results land nowhere.
  cache: Cache;
}

/** Lazy tree model of the explorer; levels are cached per connection and snapshot. See docs/en/tree.md. */
export class CatalogTree {
  private readonly connections = new Map<string, Connection>();
  private readonly listeners = new Set<(node: TreeNode | undefined) => void>();
  private readonly refreshListeners = new Set<(connectionId: string) => void>();
  private readonly logger: Logger;
  private readonly limitViewReads = limiter(MAX_VIEW_READS);

  private readonly icebergListener: { dispose(): void } | undefined;
  private readonly noticeListener: { dispose(): void } | undefined;
  private readonly optional: OptionalTree;
  private readonly modules: ModuleLevels;
  private readonly optionalListener: { dispose(): void };
  private readonly tablesListener: { dispose(): void } | undefined;

  constructor(private readonly deps: CatalogTreeDeps) {
    this.logger = deps.logger ?? silentLogger;
    this.optional = deps.optional ?? optionalTree;
    this.modules = new ModuleLevels(this.optional, this.logger);
    // A module that changed what it shows below a connection makes the tree read that connection's levels again.
    this.optionalListener = this.optional.onDidChange((connectionId) => this.reread(connectionId));
    // A module that learned something of the tables of a connection: their tooltips and menus show it, nothing is read;
    // the pass over the nodes is the one of the Iceberg rows.
    this.tablesListener = this.optional.onDidChangeTables?.((id) => this.icebergChanged(id));
    this.icebergListener = deps.iceberg?.onDidChange((connectionId) => this.icebergChanged(connectionId));
    this.noticeListener = deps.notices?.onDidChange((connectionId) => {
      const conn = this.connections.get(connectionId);
      if (conn) this.changed(conn);
    });
  }

  /** One node per profile; connections without a profile are closed and dropped. */
  roots(): TreeNode[] {
    return [...this.sync().map((conn) => conn.node), ...this.modules.roots()];
  }

  /** The children at the connection's snapshot; expanding opens a connection unless disconnected on purpose. Cached until refresh. */
  children(node: TreeNode): Promise<TreeNode[]> {
    const conn = this.connections.get(node.ref.connectionId);
    if (!conn && node.ref.kind === 'module') return this.modules.children(node);
    if (!conn || !node.hasChildren || (node.ref.kind !== 'connection' && conn.phase.status !== 'connected')) {
      return Promise.resolve([]);
    }
    const { cache } = conn;
    // aantje's own records, read anew each time: they change with every run and tool call, not with the catalog. A change
    // event of the folder brings a new Favorites node, which VS Code may ask before or after the old one.
    const records = historyChildren(node, this.deps, Date.now());
    if (records) {
      for (const child of records) {
        cache.parents.set(child.id, node);
        cache.nodes.set(child.id, child);
      }
      return Promise.resolve(records);
    }
    // VS Code may still ask a node of a replaced cache; its data must not enter the new cache.
    if (node.ref.kind !== 'connection' && cache.nodes.get(node.id) !== node) {
      return Promise.resolve([]);
    }
    let children = cache.children.get(node.id);
    if (!children) {
      children = this.load(conn, node, cache);
      cache.children.set(node.id, children);
    }
    return children;
  }

  /** The node this node was read from, while the cached children are valid. */
  parent(node: TreeNode): TreeNode | undefined {
    return (
      this.connections.get(node.ref.connectionId)?.cache.parents.get(node.id) ?? this.modules.parent(node)
    );
  }

  state(connectionId: string): ConnectionState {
    const conn = this.connections.get(connectionId);
    return conn ? stateOf(conn) : { status: 'disconnected', snapshot: 'latest' };
  }

  reader(connectionId: string): CatalogReader | undefined {
    const phase = this.connections.get(connectionId)?.phase;
    return phase?.status === 'connected' ? phase.reader : undefined;
  }

  /** Opens the connection unless it is connected. A failure does not reject but sets the `error` status. */
  async connect(connectionId: string): Promise<void> {
    const conn = this.find(connectionId);
    if (!conn || conn.phase.status === 'connected') {
      return;
    }
    if (conn.phase.status === 'error') {
      this.replaceCache(conn);
    }
    await this.open(conn);
  }

  /** Closes the reader and forgets the pinned snapshot; not expandable until `connect()`. */
  async disconnect(connectionId: string): Promise<void> {
    const conn = this.find(connectionId);
    if (!conn) {
      return;
    }
    // A refresh during an attempt starts another one when it ends: wait for all of them.
    while (conn.opening) {
      await conn.opening;
    }
    const { phase } = conn;
    conn.phase = { status: 'disconnected', autoConnect: false };
    conn.snapshot = 'latest';
    conn.allSnapshots = false;
    this.replaceCache(conn);
    this.changed(conn);
    if (phase.status === 'connected') {
      this.logger.info(`Disconnected from "${conn.profile.name}".`);
      await this.closeReader(phase.reader);
    }
    try {
      await this.deps.disconnected?.(connectionId);
    } catch (error) {
      this.logger.error(`Closing what "${conn.profile.name}" holds failed.`, error);
    }
  }

  /** Reopens a connected or failed connection (all without a node) so `latest` moves; never refreshes part of a tree. */
  refresh(node?: TreeNode): void {
    const connections = this.sync();
    const targets = node
      ? connections.filter((conn) => conn.profile.id === node.ref.connectionId)
      : connections;
    for (const conn of targets) {
      conn.allSnapshots = false;
      this.replaceCache(conn);
      if (conn.phase.status === 'connected' || conn.phase.status === 'error') {
        void this.open(conn);
      } else if (conn.phase.status === 'connecting') {
        // The attempt that is running captured the profile of before (Edit Connection, a changed setting) and belongs
        // to the cache that was just replaced: open again with the current profile when it has ended.
        void conn.opening?.then(() => {
          const { status } = conn.phase;
          if (
            this.connections.get(conn.profile.id) === conn &&
            (status === 'connected' || status === 'error')
          ) {
            void this.open(conn);
          }
        });
      }
      for (const listener of [...this.refreshListeners]) {
        listener(conn.profile.id);
      }
    }
    this.emit(node && targets[0]?.node);
  }

  /**
   * A sync to Iceberg was checked, or an optional module learned something of the tables: the rows of the copies and
   * the tooltips of the tables show it.
   */
  icebergChanged(connectionId: string): void {
    const conn = this.connections.get(connectionId);
    const rows = this.deps.iceberg?.rows(connectionId) ?? [];
    for (const node of conn?.cache.nodes.values() ?? []) {
      if (node.ref.kind === 'folder' && node.ref.folder === 'iceberg') {
        const { targetId } = node.ref;
        const row = rows.find((candidate) => candidate.targetId === targetId);
        if (row) {
          applyIcebergRow(node, row);
          this.emit(node);
        }
      } else if (conn && (this.decorateTable(conn, node) || this.modules.restyle(node))) {
        // VS Code keeps the item it was given: a new line in the tooltip needs a change event.
        this.emit(node);
      }
    }
  }

  /**
   * What others know of a table: the Iceberg state of a synced table (a line below its tooltip, and `Iceberg: n behind`
   * as its description while the lake changed it after the sync), and the line of an optional module, which marks the
   * context value as linked. True when anything changed.
   */
  private decorateTable(conn: Connection, node: TreeNode): boolean {
    if (node.ref.kind !== 'table') return false;
    const [id, schema, table] = [conn.profile.id, node.ref.schema.name, node.ref.table.name];
    return decorateTableNode(node, {
      lines: this.deps.iceberg?.tableLines(id, schema, table) ?? [],
      hint: this.deps.iceberg?.tableHint?.(id, schema, table),
      module: this.optional.tableLine?.(id, schema, table),
      marks: this.optional.tableMarks?.(id, schema, table),
      warns: this.optional.tableWarns?.(id, schema, table),
    });
  }

  /**
   * The folder Query History (or MCP Query History) of a connection, once its level was read: the node to fire a change
   * for after a run (a tool call).
   */
  queryHistoryFolder(connectionId: string, folder: RecordFolder = 'queryHistory'): TreeNode | undefined {
    const conn = this.connections.get(connectionId);
    return conn?.cache.nodes.get(folderId(conn.node.id, folder));
  }

  /**
   * Lists a part of the folder Files again (the folder, a root or a folder below it) without reopening the connection:
   * the cached levels of the node and below are dropped, and the node is reported as changed.
   */
  refreshFiles(node: TreeNode): void {
    const conn = this.connections.get(node.ref.connectionId);
    if (!conn || !listsFiles(node) || conn.cache.nodes.get(node.id) !== node) {
      return;
    }
    const below = `${node.id}/`;
    for (const map of [conn.cache.children, conn.cache.parents, conn.cache.nodes]) {
      for (const id of [...map.keys()]) {
        if (id.startsWith(below)) map.delete(id);
      }
    }
    conn.cache.children.delete(node.id);
    this.emit(node);
  }

  /**
   * Reads the levels of every connection, or of one, again without reopening it: when the Query History is switched on
   * or off, or after a sync to Iceberg, which changes the rows of a lake but not the lake.
   */
  reread(connectionId?: string): void {
    for (const conn of this.sync()) {
      if (connectionId !== undefined && conn.profile.id !== connectionId) continue;
      this.replaceCache(conn);
      this.changed(conn);
    }
    // A connection of a module of its own has no node of a lake: the whole tree is asked again, roots and all.
    if (connectionId === undefined || !this.connections.has(connectionId)) {
      this.modules.clear();
      for (const listener of [...this.listeners]) listener(undefined);
    }
  }

  /**
   * Show All Snapshots: the Snapshots folder of the connection lists every snapshot until the connection is refreshed or
   * disconnected. The levels are read again without reopening it; stable ids keep what was expanded.
   */
  showAllSnapshots(connectionId: string): void {
    const conn = this.find(connectionId);
    if (!conn || conn.allSnapshots) return;
    conn.allSnapshots = true;
    this.reread(connectionId);
  }

  /** The listener gets the id of each connection that a refresh reloads: what open reports show may be out of date. */
  onDidRefresh(listener: (connectionId: string) => void): { dispose(): void } {
    this.refreshListeners.add(listener);
    return { dispose: () => void this.refreshListeners.delete(listener) };
  }

  /** Re-reads the profiles without reopening any connection. */
  profilesChanged(): void {
    this.sync();
    this.emit(undefined);
  }

  /** Shows a connection's tree at a snapshot, or at the newest one. */
  selectSnapshot(connectionId: string, snapshot: SnapshotId | 'latest'): void {
    const conn = this.find(connectionId);
    if (!conn) {
      return;
    }
    conn.snapshot = snapshot;
    this.replaceCache(conn);
    this.changed(conn);
  }

  /** The listener gets the changed connection node, or `undefined` when the whole tree is stale. */
  onDidChange(listener: (node: TreeNode | undefined) => void): { dispose(): void } {
    this.listeners.add(listener);
    return {
      dispose: () => {
        this.listeners.delete(listener);
      },
    };
  }

  async dispose(): Promise<void> {
    this.icebergListener?.dispose();
    this.noticeListener?.dispose();
    this.optionalListener.dispose();
    this.tablesListener?.dispose();
    this.listeners.clear();
    this.refreshListeners.clear();
    const connections = [...this.connections.values()];
    this.connections.clear();
    await Promise.all(connections.map((conn) => this.release(conn)));
  }

  private find(connectionId: string): Connection | undefined {
    return this.sync().find((conn) => conn.profile.id === connectionId);
  }

  private sync(): Connection[] {
    const profiles = this.deps.profiles();
    const ids = new Set(profiles.map((profile) => profile.id));
    for (const [id, conn] of this.connections) {
      if (!ids.has(id)) {
        this.connections.delete(id);
        void this.release(conn);
      }
    }
    return profiles.map((profile) => {
      const conn = this.connections.get(profile.id) ?? newConnection(profile);
      conn.profile = profile;
      this.connections.set(profile.id, conn);
      this.present(conn);
      return conn;
    });
  }

  /** The filters by name of a connection. */
  filtersOf(connectionId: string): Filters {
    return this.deps.filters?.of(connectionId) ?? {};
  }

  private present(conn: Connection): void {
    const { phase } = conn;
    const expandable = phase.status !== 'disconnected' || phase.autoConnect;
    const notice = this.deps.notices?.of(conn.profile.id);
    const presentation = connectionPresentation(conn.profile, stateOf(conn), expandable, notice);
    // The status icon stays; the filter of the connection is named after its description.
    const filter = ownFilter(this.filtersOf(conn.profile.id), conn.node.ref);
    Object.assign(
      conn.node,
      presentation,
      filter === undefined
        ? {}
        : { description: `${presentation.description} · ${filterDescription(filter)}` },
    );
  }

  private changed(conn: Connection): void {
    this.present(conn);
    this.emit(conn.node);
  }

  private emit(node: TreeNode | undefined): void {
    for (const listener of [...this.listeners]) {
      try {
        listener(node);
      } catch (error) {
        this.logger.error('A tree change listener failed.', error);
      }
    }
  }

  private open(conn: Connection): Promise<void> {
    if (!conn.opening) {
      const previous = conn.phase;
      conn.phase = { status: 'connecting' };
      conn.opening = this.establish(conn, previous).finally(() => {
        conn.opening = undefined;
      });
      // After `opening` is set, so a listener that calls back joins this attempt.
      this.changed(conn);
    }
    return conn.opening;
  }

  // Never rejects.
  private async establish(conn: Connection, previous: Phase): Promise<void> {
    const { profile } = conn;
    conn.attempted = openingSignature(profile);
    try {
      const { reader, info } = await this.deps.open(profile);
      conn.phase = { status: 'connected', reader, info };
      this.logger.info(
        info.plain
          ? `Connected to "${profile.name}" (DuckDB ${info.plain.version}, ${info.plain.inMemory ? 'in memory' : `database "${info.plain.catalog}"`}).`
          : `Connected to "${profile.name}" (DuckLake ${info.specVersion}, latest snapshot ${info.latestSnapshot}).`,
      );
    } catch (error) {
      this.logger.error(`Cannot connect to "${profile.name}".`, error);
      if (isAzureLake(profile) && isAantjeError(error) && error.code === 'NOT_A_DUCKLAKE') {
        this.logger.info(notAttachedYet(profile.name));
      }
      conn.phase = { status: 'error', error: userMessageOf(error) };
    }
    this.changed(conn);
    if (previous.status === 'connected') {
      await this.closeReader(previous.reader);
    }
  }

  /** Whether the catalog that the connection holds (or failed with) was opened for another profile than it has now. */
  private isStale(conn: Connection): boolean {
    const { status } = conn.phase;
    return (
      (status === 'connected' || status === 'error') &&
      conn.attempted !== undefined &&
      conn.attempted !== openingSignature(conn.profile)
    );
  }

  private replaceCache(conn: Connection): void {
    conn.cache.stale.abort();
    conn.cache = newCache();
  }

  private async release(conn: Connection): Promise<void> {
    conn.cache.stale.abort();
    await conn.opening;
    if (conn.phase.status === 'connected') {
      await this.closeReader(conn.phase.reader);
    }
  }

  private async closeReader(reader: CatalogReader | undefined): Promise<void> {
    try {
      await reader?.close();
    } catch (error) {
      this.logger.error('Closing the catalog reader failed.', error);
    }
  }

  private async load(conn: Connection, node: TreeNode, cache: Cache): Promise<TreeNode[]> {
    let children: TreeNode[];
    try {
      children = await this.read(conn, node, cache);
    } catch (error) {
      if (cache.stale.signal.aborted && isAborted(error)) {
        // Nobody waits for the answer; "cancelled" would only flash up before the level is read again.
        children = [];
      } else if (isAborted(error)) {
        // Declined or cancelled is not a failure: no error log entry, no error icon.
        this.logger.info(
          `The children of "${nameOf(node)}" in "${conn.profile.name}" were not read: ${userMessageOf(error)}`,
        );
        children = [messageNode(node, userMessageOf(error), 'info')];
      } else {
        this.logger.error(`Cannot read the children of "${nameOf(node)}" in "${conn.profile.name}".`, error);
        children = [messageNode(node, userMessageOf(error), 'error')];
      }
    }
    for (const child of children) {
      cache.parents.set(child.id, node);
      cache.nodes.set(child.id, child);
      this.decorateTable(conn, child);
    }
    return children;
  }

  private read(conn: Connection, node: TreeNode, cache: Cache): Promise<TreeNode[]> {
    if (node.ref.kind === 'connection') {
      return this.readConnection(conn, node);
    }
    const { phase } = conn;
    if (phase.status !== 'connected') {
      return Promise.resolve([]);
    }
    if (listsFiles(node)) {
      const { files } = this.deps;
      return files
        ? readFiles(files, conn.profile, phase.reader, node, cache.stale.signal)
        : Promise.resolve([]);
    }
    const { viewColumns } = this.deps;
    const { reader } = phase;
    const plain = conn.profile.kind === 'plain';
    const columnsOfView: ViewReader | undefined = plain
      ? // A database keeps the columns of its views: reading them runs nothing (#512).
        async (_schema, view, snapshot) =>
          (await reader.columns(view.id, snapshot)).map(({ name, type, nullable }) => ({
            name,
            type,
            nullable,
          }))
      : viewColumns &&
        ((schema, view, snapshot) =>
          this.limitViewReads(() =>
            // The cache may have been replaced while waiting.
            cache.stale.signal.aborted
              ? Promise.resolve([])
              : viewColumns(node.ref.connectionId, schema, view, snapshot, cache.stale.signal),
          ));
    return readBelow(
      {
        reader,
        snapshot: snapshotOf(conn.snapshot, phase.info),
        columnsOfView,
        flavor: isAzureLake(conn.profile) ? 'azure' : plain ? 'plain' : undefined,
        filters: this.filtersOf(conn.profile.id),
        module: (moduleNode) => this.optional.children(moduleNode, connectionOf(conn.profile)),
      },
      node,
    );
  }

  private async readConnection(conn: Connection, node: TreeNode): Promise<TreeNode[]> {
    if (
      conn.phase.status === 'connecting' ||
      (conn.phase.status === 'disconnected' && conn.phase.autoConnect)
    ) {
      await this.open(conn);
    }
    // The attempt that this read joined may have opened the connection as it was before it was edited to another catalog:
    // asking again opens the one the connection points to now, so that one Refresh shows its tables (#426).
    for (let again = 0; again < 3 && this.isStale(conn); again++) await this.open(conn);
    const { phase } = conn;
    switch (phase.status) {
      case 'error':
        return [messageNode(node, phase.error, 'error')];
      case 'connected': {
        if (conn.profile.kind === 'plain') {
          return this.readDatabase(conn, node, phase.reader, phase.info);
        }
        // Connecting and refreshing check the copies to Iceberg again; the rows show the result when it is in.
        void this.deps.iceberg?.check(conn.profile.id);
        const [schemas, total] = await Promise.all([
          phase.reader.schemas(snapshotOf(conn.snapshot, phase.info)),
          this.snapshotCount(conn.profile, phase.reader),
        ]);
        return [
          ...schemaNodes(node, schemas, this.filtersOf(conn.profile.id)),
          folderNode(node, {
            folder: 'snapshots',
            total,
            limit: conn.allSnapshots ? 'all' : snapshotLimitOf(this.deps.snapshotLimit?.()),
          }),
          // Quack: the server reads the files, not aantje.
          ...(this.deps.files && conn.profile.kind !== 'quack'
            ? [folderNode(node, { folder: 'files' })]
            : []),
          ...historyFolders(node, this.deps),
          ...(this.deps.iceberg?.rows(conn.profile.id) ?? []).map((row) => icebergNode(node, row)),
          ...(await this.modules.folders(node, conn.profile)),
        ];
      }
      default:
        return [];
    }
  }

  /**
   * A DuckDB database without DuckLake (#512): its schemas, the Files folder when it has folders, and the histories; no
   * snapshots, copies to Iceberg or folders of the optional modules.
   */
  private async readDatabase(conn: Connection, node: TreeNode, reader: CatalogReader, info: CatalogInfo) {
    const { profile } = conn;
    const folders = profile.kind === 'plain' && (profile.fileRoots?.length ?? 0) > 0;
    return [
      ...schemaNodes(node, await reader.schemas(info.latestSnapshot), this.filtersOf(profile.id), true),
      ...(await attachedFolder(reader, node, this.logger, profile.name)),
      ...(this.deps.files && folders ? [folderNode(node, { folder: 'files' })] : []),
      ...historyFolders(node, this.deps),
    ];
  }

  // Failing only drops the count: a catalog whose snapshots cannot be counted still shows its schemas.
  private async snapshotCount(
    profile: ConnectionProfile,
    reader: CatalogReader,
  ): Promise<number | undefined> {
    try {
      return await reader.snapshotCount();
    } catch (error) {
      this.logger.warn(`Cannot count the snapshots of "${profile.name}": ${userMessageOf(error)}`);
      return undefined;
    }
  }
}

function newCache(): Cache {
  return { children: new Map(), parents: new Map(), nodes: new Map(), stale: new AbortController() };
}

function newConnection(profile: ConnectionProfile): Connection {
  return {
    profile,
    node: {
      // Encoded, so no connection id can look like a node id below another connection.
      id: connectionNodeId(profile.id),
      ref: { kind: 'connection', connectionId: profile.id },
      ...connectionPresentation(profile, { status: 'disconnected', snapshot: 'latest' }, true),
    },
    phase: { status: 'disconnected', autoConnect: true },
    snapshot: 'latest',
    allSnapshots: false,
    cache: newCache(),
  };
}

function stateOf({ phase, snapshot }: Connection): ConnectionState {
  switch (phase.status) {
    case 'connected':
      return {
        status: 'connected',
        specVersion: phase.info.specVersion,
        latestSnapshot: phase.info.latestSnapshot,
        snapshot,
        ...(phase.info.plain === undefined ? {} : { plain: phase.info.plain }),
      };
    case 'error':
      return { status: 'error', snapshot, error: phase.error };
    default:
      return { status: phase.status, snapshot };
  }
}

function snapshotOf(selected: SnapshotId | 'latest', info: CatalogInfo): SnapshotId {
  return selected === 'latest' ? info.latestSnapshot : selected;
}

// A folder is named after its owner; "Columns" alone says too little in the log.
function nameOf({ label, ref }: TreeNode): string {
  if (ref.kind !== 'folder') {
    return label;
  }
  const owner =
    'table' in ref ? ref.table.name : 'view' in ref ? ref.view.name : 'schema' in ref ? ref.schema.name : '';
  return owner === '' ? label : `${owner}/${label}`;
}

// A new Azure DuckLake gets its tables from its first attach, which runs after the connection was saved: the explorer
// can open it in between, or the creation broke off before it.
function notAttachedYet(name: string): string {
  return `"${name}" is an Azure DuckLake without DuckLake tables yet: the first attach of Create Azure DuckLake creates them. If the creation is still running, wait until it reports the lake as created, then click Refresh in the title of the explorer. If it was interrupted, run "aantje: Finish Creating Azure DuckLake..." from the Command Palette (Ctrl+Shift+P or F1).`;
}
