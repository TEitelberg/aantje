import { queryCancelled } from '../catalog/drivers/limits';
import { AantjeError } from '../errors';
import { openingSignature } from '../connections/profile';
import type { ConnectionProfile } from '../connections/profile';
import type { ScriptParameter } from './parameters';
import { claimFile } from './file-claims';
import type { Claimant } from './file-claims';
import type { GuardUi } from './run-guards';
import type { SessionMode } from './session';

export { unclaim } from './file-claims';
export type { Claimant } from './file-claims';

// The ports of the SQL editors: the explorer and the questions to the user, and what a document can be bound to (#185): a
// DuckLake connection, or a connection of an optional module, which has a session of its own and no lake.

/** A connection of an optional module (#185): it has a session of its own and no lake. */
export interface ModuleConnectionRef {
  readonly kind: 'module';
  readonly id: string;
  readonly name: string;
  readonly module: string;
  /** Changes when what the session is opened with changes: then its open sessions close. */
  readonly signature: string;
}

/** What a document can be bound to: a DuckLake connection, or a connection of an optional module. */
export type EditorConnection = ConnectionProfile | ModuleConnectionRef;

/** What makes a session of the connection outdated when it changes. */
export const signatureOf = (connection: EditorConnection): string =>
  connection.kind === 'module' ? `module ${connection.signature}` : openingSignature(connection);

// The read-only mode exists to avoid the lock of a DuckDB file; a Quack server has none and enforces its own rights, a
// connection of a module has no lake: the systems behind its catalogs decide, and a DuckDB database without DuckLake
// shares one database with its explorer, which the connection opens read-only or not (#512).
export function hasReadOnlySessions(profile: EditorConnection): boolean {
  return profile.kind !== 'quack' && profile.kind !== 'module' && profile.kind !== 'plain';
}

/** Whether the session locks the catalog file so that no one else, the explorer included, can read it. */
export function holdsFileExclusively(profile: EditorConnection, mode: SessionMode): boolean {
  return profile.kind === 'duckdb' && mode === 'read-write';
}

/** Whether the session holds the file exclusively; a DuckDB file is then claimed for the document (one writer per file; `unclaim` gives it up). */
export function claim(
  claimant: Claimant,
  all: Iterable<Claimant>,
  profile: EditorConnection,
  mode: SessionMode,
): boolean {
  const exclusive = holdsFileExclusively(profile, mode);
  if (exclusive && profile.kind === 'duckdb') claimFile(claimant, all, profile);
  return exclusive;
}

/** The explorer, as far as the editor needs it. */
export interface ExplorerPort {
  status(connectionId: string): 'disconnected' | 'connecting' | 'connected' | 'error';
  disconnect(connectionId: string): Promise<void>;
  /** Reconnects a connection that the editor disconnected, once its session failed to open or closed. */
  connect(connectionId: string): void;
  /** Reloads the connection so that the tree shows what a run changed. */
  refresh(connectionId: string): void;
  /** Reads the levels of a connection again without reopening it: a run changed a catalog of an optional module (#175). */
  reread?(connectionId: string): void;
}

export interface QueryUi extends GuardUi {
  info(message: string): void;
  /** The id of the chosen connection, or undefined when the user cancels. */
  pickConnection(profiles: readonly EditorConnection[]): Promise<string | undefined>;
  /** Shows progress with a Cancel button that aborts the task's signal. */
  withProgress<T>(title: string, task: (cancel: AbortSignal) => Promise<T>): Promise<T>;
  /**
   * The dialog of the parameters (`parameters.vscode.ts`): the values by name, or undefined when cancelled. Without it a
   * run asks for none, and DuckDB reports a placeholder that has no value.
   */
  askParameters?(
    parameters: readonly ScriptParameter[],
    initial: Readonly<Record<string, string>>,
  ): Promise<Record<string, string> | undefined>;
}

/**
 * Before a hidden read of aantje: throws when it was cancelled, and refuses it inside the transaction of the user: one
 * that is interrupted or fails aborts the transaction, and its COMMIT would then lose the rows; waiting for the read
 * instead would hold the user's run and Cancel.
 */
export function deny(session: { readonly inTransaction: string }, signal: AbortSignal): void {
  if (signal.aborted) throw queryCancelled();
  if (session.inTransaction !== 'none') {
    throw new AantjeError(
      'QUERY_FAILED',
      'A transaction is open in this editor: run COMMIT or ROLLBACK first.',
    );
  }
}
