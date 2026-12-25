import type { PlainProfile } from '../connections/profile';
import { openingSignature } from '../connections/profile';
import { AantjeError } from '../errors';
import type { Logger } from '../log';
import type { PlainDatabase, PlainOpenOptions } from './database';

/** A database to use for a while: `release` gives it back (and closes it, when it was opened for the borrower). */
export interface PlainLease {
  readonly database: PlainDatabase;
  readonly release: () => void;
}

/** Something that holds connections of a database and gives them back before it closes (the SQL editors, the tree). */
export type WillClose = (profileId: string) => Promise<void> | void;

interface Entry {
  readonly signature: string;
  readonly opening: Promise<PlainDatabase>;
  /** The database once it opened; undefined while it opens and after it failed. */
  database?: PlainDatabase;
}

/**
 * The one DuckDB of each `plain` connection (#512). The first `acquire` opens it, the following ones share it as long
 * as the profile opens the same way (`openingSignature`); `close` ends it after the holders gave their connections
 * back. A database that closed on its own (the engine invalidated it) is forgotten, and the next `acquire` opens it
 * again.
 */
export class PlainDatabases {
  private readonly entries = new Map<string, Entry>();
  private readonly willClose = new Set<WillClose>();
  private readonly didClose = new Set<(profileId: string) => void>();

  constructor(
    private readonly open: (
      profile: PlainProfile,
      options?: Pick<PlainOpenOptions, 'create'>,
    ) => Promise<PlainDatabase>,
    private readonly logger?: Pick<Logger, 'info' | 'error'>,
  ) {}

  /** The database of the profile, opened on first use. A profile that opens another way closes the old one first. */
  async acquire(profile: PlainProfile): Promise<PlainDatabase> {
    const signature = openingSignature(profile);
    const entry = this.entries.get(profile.id);
    if (entry?.signature === signature && !entry.database?.closed) {
      return entry.opening;
    }
    if (entry) {
      await this.close(profile.id);
      // Another caller may have opened it while the old one closed.
      const again = this.entries.get(profile.id);
      if (again?.signature === signature) return again.opening;
    }
    const opening = this.open(profile);
    const created: Entry = { signature, opening };
    this.entries.set(profile.id, created);
    try {
      const database = await opening;
      created.database = database;
      database.onDidClose(() => {
        if (this.entries.get(profile.id) === created) this.entries.delete(profile.id);
        for (const listener of [...this.didClose]) listener(profile.id);
      });
      this.logger?.info(
        `Opened the DuckDB database "${profile.name}" (${database.inMemory ? 'in memory' : database.catalog}${database.readOnly ? ', read-only' : ''}).`,
      );
      return database;
    } catch (error) {
      if (this.entries.get(profile.id) === created) this.entries.delete(profile.id);
      throw error;
    }
  }

  /**
   * A database for a test of the profile, which may not be saved yet: the connection's own when it opens the same way,
   * else one of its own that `release` closes. The engine opens a file once per process, so an open database of this
   * connection that opens another way is closed first; one of another connection on the same file refuses the test.
   */
  async borrow(profile: PlainProfile, options?: Pick<PlainOpenOptions, 'create'>): Promise<PlainLease> {
    const signature = openingSignature(profile);
    const own = this.entries.get(profile.id);
    if (own?.signature === signature) {
      const database = await own.opening.catch(() => undefined);
      if (database && !database.closed) return { database, release: () => undefined };
    }
    if (profile.path !== undefined) {
      for (const [id, entry] of this.entries) {
        const holder = entry.database;
        if (!holder || holder.closed || holder.profile.path !== profile.path) continue;
        if (id !== profile.id) {
          throw new AantjeError(
            'LOCKED',
            `"${profile.path}" is open in the connection "${holder.profile.name}". Disconnect it there, then try again.`,
          );
        }
        await this.close(id);
      }
    }
    const database = await this.open(profile, options);
    return { database, release: () => database.close() };
  }

  /** The open database of a connection, without opening one. */
  peek(profileId: string): PlainDatabase | undefined {
    const database = this.entries.get(profileId)?.database;
    return database?.closed ? undefined : database;
  }

  /**
   * Closes the database of a connection: the holders (`onWillClose`) give their connections back first; a database in
   * memory loses what it holds.
   */
  async close(profileId: string): Promise<void> {
    const entry = this.entries.get(profileId);
    if (!entry) return;
    this.entries.delete(profileId);
    const database = await entry.opening.catch(() => undefined);
    if (!database || database.closed) return;
    for (const listener of [...this.willClose]) {
      try {
        await listener(profileId);
      } catch (error) {
        this.logger?.error(
          `Closing what holds the DuckDB database "${database.profile.name}" failed.`,
          error,
        );
      }
    }
    database.close();
    this.logger?.info(`Closed the DuckDB database "${database.profile.name}".`);
  }

  /** Closes the databases of connections that are gone or open another way now (an edited path, read-only switched). */
  async sync(profiles: readonly { readonly id: string; readonly kind: string }[]): Promise<void> {
    const current = new Map(profiles.map((profile) => [profile.id, profile]));
    for (const [id, entry] of [...this.entries]) {
      const profile = current.get(id);
      if (profile?.kind !== 'plain' || openingSignature(profile as PlainProfile) !== entry.signature) {
        await this.close(id);
      }
    }
  }

  /** Called before a database closes, with the id of its connection; the close waits for it. */
  onWillClose(listener: WillClose): { dispose(): void } {
    this.willClose.add(listener);
    return { dispose: () => void this.willClose.delete(listener) };
  }

  /** Called after a database closed, also one that the engine invalidated. */
  onDidClose(listener: (profileId: string) => void): { dispose(): void } {
    this.didClose.add(listener);
    return { dispose: () => void this.didClose.delete(listener) };
  }

  async dispose(): Promise<void> {
    for (const id of [...this.entries.keys()]) await this.close(id);
  }
}
