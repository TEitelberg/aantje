import type { Driver } from '../catalog/drivers/driver';
import type {
  CatalogColumnEntry,
  CatalogEntry,
  CatalogInfo,
  CatalogReader,
  ColumnInfo,
  SchemaInfo,
  TableInfo,
  ViewInfo,
} from '../catalog/model';
import { AantjeError } from '../errors';
import { attachedReader } from './attached';
import { figuresReader } from './figures';
import { PlainCatalog, textOrNull } from './catalog';
import type { RelationRow } from './catalog';
import type { PlainDatabase } from './database';
import { StableIds } from './ids';

// The reader of a DuckDB database without DuckLake (#512). It answers what the tree, the SQL editor, the searches and
// the compares read of a catalog (schemas, tables, views, macros, columns) from DuckDB's own catalog functions, on
// connections of the shared database. It has no snapshots: every read ignores the snapshot it is given. What only a
// DuckLake can tell (snapshots, files, growth, maintenance, statistics of the data files) fails with NOT_A_DUCKLAKE.

// The ids stay the same across the readers of a database, which a refresh replaces.
const idsOf = new WeakMap<PlainDatabase, StableIds>();

/** What a DuckDB database without DuckLake cannot answer; the menus hide what asks it, a command of the palette gets this. */
export const notALake = (what: string): AantjeError =>
  new AantjeError(
    'NOT_A_DUCKLAKE',
    `${what} needs a DuckLake. This connection is a DuckDB database without DuckLake.`,
  );

const lakeOnly = (what: string) => (): Promise<never> => Promise.reject(notALake(what));

// The methods of a reader that only a DuckLake answers.
const LAKE_ONLY = {
  properties: lakeOnly('The properties of the catalog'),
  scheduledForDeletion: lakeOnly('The files scheduled for deletion'),
  expirableSnapshots: lakeOnly('Expire Snapshots'),
  storage: lakeOnly('The storage of the data files'),
  smallFiles: lakeOnly('The small files of the tables'),
  deleteFiles: lakeOnly('The delete files of the tables'),
  lakeGrowth: lakeOnly('Growth'),
  growthChanges: lakeOnly('Growth'),
  snapshotChanges: lakeOnly('The changes of a snapshot'),
  snapshotActivity: lakeOnly('Activity'),
  lifetime: lakeOnly('The lifetime of an object'),
  droppedObjects: lakeOnly('Restore Dropped Object'),
  tableStatistics: lakeOnly('The statistics of a table'),
  columnBytes: lakeOnly('The bytes of the columns'),
  columnFileRanges: lakeOnly('The value ranges of the data files'),
  consistency: lakeOnly('Check Health'),
  maintenanceFacts: lakeOnly('Maintenance'),
  deletedSmallFiles: lakeOnly('Maintenance'),
  deleteHeavyTables: lakeOnly('Maintenance'),
  fileLocations: lakeOnly('The data files of a table'),
  schemaHistory: lakeOnly('Schema History'),
  columnHistory: lakeOnly('Schema History'),
  catalogDatabase: lakeOnly('The Catalog Dashboard'),
  lastTableChanges: lakeOnly('The last changes of the tables'),
} satisfies Partial<CatalogReader>;

const entryOf = (kind: 'table' | 'view', row: RelationRow): CatalogEntry => ({
  kind,
  id: row.id,
  name: row.name,
  schemaId: row.schemaId,
  schemaName: row.schema,
});

/** The columns and nested fields of each table, flat, with the ids from the top-level column down. */
function flatColumns(columns: ReadonlyMap<number, readonly ColumnInfo[]>): Map<number, CatalogColumnEntry[]> {
  const result = new Map<number, CatalogColumnEntry[]>();
  for (const [id, top] of columns) {
    const flat: CatalogColumnEntry[] = [];
    const walk = (field: ColumnInfo, above: readonly number[], path: readonly string[]): void => {
      flat.push({ ids: [...above, field.id], path: [...path, field.name], type: field.type });
      for (const child of field.children) walk(child, [...above, field.id], [...path, field.name]);
    };
    for (const field of top) walk(field, [], []);
    result.set(id, flat);
  }
  return result;
}

export function createPlainReader(driver: Driver, database: PlainDatabase): CatalogReader {
  let ids = idsOf.get(database);
  if (ids === undefined) {
    ids = new StableIds();
    idsOf.set(database, ids);
  }
  const reads = new PlainCatalog((sql, params = []) => driver.query(sql, params), database, ids);
  const generation = database.nextGeneration();

  return {
    info: (): Promise<CatalogInfo> =>
      Promise.resolve({
        specVersion: '',
        latestSnapshot: generation,
        plain: {
          catalog: reads.catalog,
          version: database.version,
          inMemory: database.inMemory,
          readOnly: database.readOnly,
        },
      }),
    snapshots: () => Promise.resolve([]),
    snapshotCount: () => Promise.resolve(0),
    metadata: () => Promise.resolve([]),
    async schemas(): Promise<SchemaInfo[]> {
      // The schema `main` of a database is internal for DuckDB; every schema of the database is shown.
      const rows = await driver.query(
        'SELECT schema_name, comment FROM duckdb_schemas() WHERE database_name = ? ORDER BY schema_name',
        [reads.catalog],
      );
      return rows.map((row) => ({
        id: reads.schemaId(String(row.schema_name)),
        name: String(row.schema_name),
        comment: textOrNull(row.comment),
      }));
    },
    async tables(wanted): Promise<TableInfo[]> {
      return (await reads.tables())
        .filter((row) => row.schemaId === wanted)
        .map((row) => ({
          id: row.id,
          schemaId: row.schemaId,
          name: row.name,
          comment: row.comment,
          stats: { rows: row.rows, files: 0, sizeBytes: 0 },
        }));
    },
    async views(wanted): Promise<ViewInfo[]> {
      const rows = (await reads.views()).filter((row) => wanted === null || row.schemaId === wanted);
      return Promise.all(rows.map((row) => reads.view(row)));
    },
    async columns(id): Promise<ColumnInfo[]> {
      const table = (await reads.tables()).find((row) => row.id === id);
      if (table) return (await reads.tableColumns([table])).get(id) ?? [];
      const asView = (await reads.views()).find((row) => row.id === id);
      return asView ? reads.viewColumns(asView) : [];
    },
    async entries(): Promise<CatalogEntry[]> {
      const [tables, views] = await Promise.all([reads.tables(), reads.views()]);
      return [...tables.map((row) => entryOf('table', row)), ...views.map((row) => entryOf('view', row))];
    },
    columnEntries: async () => flatColumns(await reads.tableColumns(await reads.tables())),
    macros: (wanted) => reads.macros(wanted),
    partitioning: () => Promise.resolve(undefined),
    sortOrder: () => Promise.resolve(undefined),
    tags: () => Promise.resolve({ table: [], columns: [] }),
    storedDirectories: () => Promise.resolve([]),
    engineTableDdl: (schemaName, tableName) => reads.tableDdl(schemaName, tableName),
    tableKeys: (schemaName, tableName) => reads.tableKeys(schemaName, tableName),
    attached: attachedReader((sql, params = []) => driver.query(sql, params), reads.catalog),
    figures: figuresReader((sql, params = []) => driver.query(sql, params), reads.catalog),
    ...LAKE_ONLY,
    close: () => driver.close(),
  };
}
