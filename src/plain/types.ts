import type * as Duckdb from '@duckdb/node-api';
import type { Engine } from '../duckdb/engine';

// The type of a column of a `plain` database in the words of a DuckLake column (`ColumnInfo.type`), so that the DDL,
// the compares and the SQL editor treat both kinds alike. The type comes from the engine (the column types of a
// prepared `SELECT ... LIMIT 0`), never from parsing its text. A type DuckLake has no name for (an array, an enum, a
// union, a bit string) keeps DuckDB's text, which `typeName` of `catalog/ddl.ts` passes through.

/** A nested column as the reader builds it: its DuckLake type name and its fields, element or key and value. */
export interface ColumnShape {
  readonly type: string;
  readonly children: readonly { readonly name: string; readonly shape: ColumnShape }[];
}

export function columnShape(engine: Engine, type: Duckdb.DuckDBType): ColumnShape {
  const id = engine.DuckDBTypeId;
  const leaf = (name: string): ColumnShape => ({ type: name, children: [] });
  switch (type.typeId) {
    case id.STRUCT: {
      const struct = type;
      return {
        type: 'struct',
        children: struct.entryTypes.map((entryType, index) => ({
          name: struct.entryNames[index] ?? '',
          shape: columnShape(engine, entryType),
        })),
      };
    }
    case id.LIST: {
      const list = type;
      return { type: 'list', children: [{ name: 'element', shape: columnShape(engine, list.valueType) }] };
    }
    case id.MAP: {
      const map = type;
      return {
        type: 'map',
        children: [
          { name: 'key', shape: columnShape(engine, map.keyType) },
          { name: 'value', shape: columnShape(engine, map.valueType) },
        ],
      };
    }
    case id.DECIMAL: {
      const decimal = type;
      return leaf(`decimal(${decimal.width},${decimal.scale})`);
    }
    case id.VARCHAR:
      // JSON is a VARCHAR with an alias.
      return leaf(type.alias?.toUpperCase() === 'JSON' ? 'json' : 'varchar');
    default:
      return leaf(LEAF_NAMES[String(id[type.typeId])] ?? type.toString());
  }
}

/** DuckLake names of DuckDB's leaf types (the inverse of `LEAF_TYPES` of `catalog/ddl.ts`), by `DuckDBTypeId` name. */
const LEAF_NAMES: Readonly<Record<string, string>> = {
  BOOLEAN: 'boolean',
  TINYINT: 'int8',
  SMALLINT: 'int16',
  INTEGER: 'int32',
  BIGINT: 'int64',
  HUGEINT: 'int128',
  UTINYINT: 'uint8',
  USMALLINT: 'uint16',
  UINTEGER: 'uint32',
  UBIGINT: 'uint64',
  UHUGEINT: 'uint128',
  FLOAT: 'float32',
  DOUBLE: 'float64',
  TIME: 'time',
  TIME_NS: 'time_ns',
  TIME_TZ: 'timetz',
  DATE: 'date',
  TIMESTAMP: 'timestamp',
  TIMESTAMP_TZ: 'timestamptz',
  TIMESTAMP_TZ_NS: 'timestamptz_ns',
  TIMESTAMP_S: 'timestamp_s',
  TIMESTAMP_MS: 'timestamp_ms',
  TIMESTAMP_NS: 'timestamp_ns',
  INTERVAL: 'interval',
  BLOB: 'blob',
  UUID: 'uuid',
  VARIANT: 'variant',
  GEOMETRY: 'geometry',
};
