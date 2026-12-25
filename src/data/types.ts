import type { SnapshotId } from '../catalog/model';
import type { ConnectionProfile } from '../connections/profile';
import type { Logger } from '../log';
import type { PlainLease } from '../plain/registry';
import type { ResolvedStorage } from '../storage/config';

export const PREVIEW_LIMIT = 1000;
/** The most rows that Preview File shows of a file of the Files folder (owner, 2026-12-03). */
export const FILE_PREVIEW_LIMIT = 10_000;

/** Plain (unquoted) names. */
export interface TableRef {
  readonly schema: string;
  readonly table: string;
  /**
   * The database of a table attached to the shared DuckDB of a DuckDB database without DuckLake (#552); without it the
   * table is the connection's own.
   */
  readonly catalog?: string;
}

export type GridValue = string | number | boolean | null;

export interface GridColumn {
  readonly name: string;
  /** DuckDB type name, e.g. `DECIMAL(10,2)`. */
  readonly type: string;
  readonly kind: 'number' | 'boolean' | 'text' | 'nested';
}

/** Kind of a change grid row; an update is the pair `update-before`, directly followed by `update-after`. */
export type RowKind = 'insert' | 'delete' | 'update-before' | 'update-after';

/**
 * A change grid starts with `snapshot_id`, `rowid` and `change_type`, then the table's columns; the grid of Data Compare
 * with `#`, `difference` and `side`.
 */
export const CHANGE_COLUMNS = 3;

export interface GridData {
  readonly table: TableRef;
  readonly columns: readonly GridColumn[];
  readonly rows: readonly (readonly GridValue[])[];
  readonly limit: number;
  /** The table has more rows than `limit`. */
  readonly truncated: boolean;
  readonly elapsedMs: number;
  /** Changes only: the kind of each row, in the order of `rows`. */
  readonly rowKinds?: readonly RowKind[];
  /** Changes only: the line above the rows. */
  readonly summary?: string;
  /** Changes only: `compare` for the rows of Data Compare, which word the marks for two tables. */
  readonly rowMode?: 'compare';
}

export interface S3Settings {
  /** `host:port` or `http(s)://host:port`; empty means the AWS default. */
  readonly endpoint?: string;
  readonly region?: string;
  readonly urlStyle?: 'path' | 'vhost';
}

export interface S3Credentials {
  readonly keyId: string;
  readonly secretKey: string;
}

export interface DataAccess {
  readonly profile: ConnectionProfile;
  /** PostgreSQL password from the secret storage. */
  readonly password?: string;
  /** Entra login: `password` is a token, and this gets another one; a long session calls it before the old one runs out. */
  readonly renewPassword?: () => Promise<string>;
  /**
   * Whether the user has confirmed trust in this connection's views. When the relation actually read at the snapshot is
   * a view and this is not set, the guard refuses with `VIEW_UNTRUSTED` instead of binding the view's SQL; the command
   * layer then asks and retries. Decided from what is read, not from the tree node, so a table that is a view at an older
   * snapshot (or was turned into one) is covered too.
   */
  readonly viewsTrusted?: boolean;
  /** Undefined means the latest snapshot. */
  readonly snapshot?: SnapshotId;
  /** Where the data files live and how to sign in there; undefined for a local lake without S3 settings or keys. */
  readonly storage?: ResolvedStorage;
  /** DuckDB `extension_directory`; undefined keeps the DuckDB default (extensions download on first use). */
  readonly extensionDirectory?: string;
  /** Limit of the attach and the query, in ms; undefined means none. Extension downloads do not count. */
  readonly timeoutMs?: number;
  /** Limit of installing and loading the extensions, in ms; undefined means 5 minutes. Test seam, not a setting. */
  readonly extensionTimeoutMs?: number;
  /** Where failures that cannot be reported to the caller go, e.g. an engine that does not close cleanly. */
  readonly log?: Pick<Logger, 'warn'>;
  /**
   * The shared database of a `plain` connection (#512), which the access factory sets for one: a read takes a connection
   * of it instead of attaching a lake in an engine of its own.
   */
  readonly plainDatabase?: () => Promise<PlainLease>;
}

/** A column of a table or view as DuckDB resolves it. */
export interface RelationColumn {
  readonly name: string;
  /** DuckDB type name, e.g. `STRUCT(a INTEGER)`. */
  readonly type: string;
  readonly nullable: boolean;
}
