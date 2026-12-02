import { existsSync, realpathSync } from 'node:fs';
import { resolve } from 'node:path';
import { AantjeError } from '../errors';

/** A document of the SQL editor, as far as the claim of a DuckDB file sees it. */
export interface Claimant {
  readonly name: string;
  /** The catalog file that the session of this document has, or is opening, for writing. */
  writesFile?: string;
}

/** One file by two spellings (a link, the case of a case-insensitive file system) is one file; a missing one fails to open. */
function fileOf(path: string): string {
  return existsSync(path) ? realpathSync.native(path) : resolve(path);
}

/**
 * Two writable sessions on one DuckDB file would not lock each other out: each has its own DuckDB instance, and one of
 * them loses what the other committed. The claim is made before the first await, so two runs cannot both pass.
 */
export function claimFile(
  claimant: Claimant,
  all: Iterable<Claimant>,
  profile: { name: string; path: string },
): void {
  const file = fileOf(profile.path);
  for (const other of all) {
    if (other !== claimant && other.writesFile === file) {
      throw new AantjeError(
        'QUERY_FAILED',
        `${other.name} has ${profile.name} open for writing, and a DuckDB file takes one writer. Close the session of ${other.name} (Close Session in its status bar menu) or switch this editor to a read-only session.`,
      );
    }
  }
  claimant.writesFile = file;
}

export function unclaim(claimant: Claimant): void {
  claimant.writesFile = undefined;
}
