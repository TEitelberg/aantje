import type { SqlSession } from '../sql/session';
import type { SessionPlace } from './context';

// The stand-in of the optional modules among the connections (#185): they have none. A module that brings a catalog that
// stands on its own lists it here; the SQL editors, the explorer and the MCP server show it after the DuckLake
// connections and open its session through the module, which has no lake.

/** A connection of a module, as the rest of aantje sees it. */
export interface ModuleConnection {
  /** Unique among all connections: a module prefixes the ids of its own. */
  readonly id: string;
  readonly name: string;
  /** The name of the module, which the MCP server gives as the kind of the connection. */
  readonly module: string;
  /** Changes when what its session is opened with changes: then the open sessions close. */
  readonly signature: string;
}

export interface OptionalConnections {
  list(): readonly ModuleConnection[];
  /** Opens a session of the connection for a SQL document or a call of the MCP server. */
  openSession(id: string, place: SessionPlace, signal: AbortSignal): Promise<SqlSession>;
  /**
   * The ids of lake connections that entries of the module still name. A new connection never gets one of them, so that an
   * entry whose connection was removed does not attach to an unrelated connection that has the same name and with it the
   * keys the entry has stored.
   */
  reservedIds(): readonly string[];
  /**
   * Tells when the list changed, and when a setting of the module changed what it adds to a session (its switch among
   * them): the MCP server then closes the sessions of the lakes, so that none keeps what the module gave before (#363).
   */
  onDidChange(listener: () => void): { dispose(): void };
}

export const optionalConnections: OptionalConnections = {
  list: () => [],
  reservedIds: () => [],
  openSession: () => Promise.reject(new Error('No optional module has connections of its own.')),
  onDidChange: () => ({ dispose: () => undefined }),
};
