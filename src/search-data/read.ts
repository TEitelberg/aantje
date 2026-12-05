// The tables that a search reads, from the catalog: those of the lake, of a schema or the one table, at the snapshot the
// tree shows, with the size of their files. Views are left out; they read the tables that are searched anyway.
import type { CatalogReader, SnapshotId } from '../catalog/model';
import { tableLabel } from '../shell/model';
import type { SearchScope, SearchTable } from './model';

// Schemas whose tables are read at the same time: a lake can have hundreds of schemas.
const READ_AT_ONCE = 4;

/** The tables of the scope at the snapshot, by schema and name. */
export async function scopeTables(
  reader: Pick<CatalogReader, 'schemas' | 'tables'>,
  snapshot: SnapshotId,
  scope: SearchScope,
): Promise<SearchTable[]> {
  const schemaId = scope.kind === 'table' ? scope.schemaId : scope.kind === 'schema' ? scope.id : undefined;
  const schemas = (await reader.schemas(snapshot)).filter(
    ({ id }) => schemaId === undefined || id === schemaId,
  );
  const found: SearchTable[] = [];
  for (let start = 0; start < schemas.length; start += READ_AT_ONCE) {
    const batch = await Promise.all(
      schemas.slice(start, start + READ_AT_ONCE).map(async (schema) =>
        (await reader.tables(schema.id, snapshot)).map((table): SearchTable => ({
          id: table.id,
          schemaId: schema.id,
          schema: schema.name,
          name: table.name,
          sizeBytes: table.stats.sizeBytes,
        })),
      ),
    );
    found.push(...batch.flat());
  }
  return found
    .filter((table) => scope.kind !== 'table' || table.id === scope.id)
    .toSorted((a, b) => tableLabel(a).localeCompare(tableLabel(b)));
}
