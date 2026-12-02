import type { ConnectionKind, ConnectionProfile } from '../connections/profile';

// What a module is told of the session that its add-ons are for (#170).

/** The sessions that add-ons are for: a document of the SQL editor, and the one of a call of the MCP server. */
export type SessionPlace = 'editor' | 'mcp';

/** The connection of a session. */
export interface SessionConnection {
  readonly id: string;
  readonly name: string;
  readonly kind: ConnectionKind;
}

/** What a module sees of a session when it is asked for its add-ons. */
export interface SessionContext {
  readonly place: SessionPlace;
  readonly connection: SessionConnection;
}

/** The connection of a profile, as a module sees it. */
export function connectionOf(profile: ConnectionProfile): SessionConnection {
  return { id: profile.id, name: profile.name, kind: profile.kind };
}
