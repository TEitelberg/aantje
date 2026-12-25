import { basename } from 'node:path';
import { nodeFileSystem } from '../catalog-dashboard/read';
import type { CatalogFileSystem } from '../catalog-dashboard/read';
import type { CatalogReader } from '../catalog/model';
import type { ConnectionProfile } from '../connections/profile';
import { notALake } from '../plain/reader';
import { AantjeError } from '../errors';
import type { DatabaseDashboardData } from './model';

/** The table whose segments the page shows. */
export interface StoragePick {
  readonly schema: string;
  readonly table: string;
}

/** Reads the dashboard of a DuckDB database without DuckLake, with the segments of a picked table that is still there. */
export async function readDatabaseDashboard(
  reader: CatalogReader,
  profile: ConnectionProfile,
  pick: StoragePick | undefined,
  files: CatalogFileSystem = nodeFileSystem,
  now = new Date(),
): Promise<DatabaseDashboardData> {
  if (profile.kind !== 'plain') {
    throw new AantjeError(
      'INVALID_PROFILE',
      'The Database Dashboard is for a DuckDB database without DuckLake; the Catalog Dashboard shows a lake.',
    );
  }
  const { figures: source } = reader;
  if (!source) throw notALake('The Database Dashboard');
  const [figures, segments, walBytes] = await Promise.all([
    source.read(),
    pick && source.storage(pick.schema, pick.table),
    profile.path === undefined ? undefined : files.size(`${profile.path}.wal`),
  ]);
  return {
    connection: profile.name,
    readAt: now.toISOString(),
    file: profile.path === undefined ? null : basename(profile.path),
    ...(profile.path === undefined ? {} : { walBytes: walBytes ?? 0 }),
    readOnly: profile.readOnly === true,
    figures,
    ...(pick && segments ? { storage: { schema: pick.schema, table: pick.table, segments } } : {}),
  };
}
