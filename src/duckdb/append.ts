import type * as Duckdb from '@duckdb/node-api';
import { messageOf } from '../errors';
import type { Engine } from './engine';

/**
 * A value of a row that `appendRows` writes: a number for a number column (whole for an integer column), numbers for an
 * ARRAY or LIST column, text, a boolean, or NULL.
 */
export type AppendValue = number | bigint | string | boolean | null | readonly number[];

/** The rows of one data chunk of DuckDB, its standard vector size. */
const CHUNK_ROWS = 2048;

/** Where `appendRows` writes: a table of a catalog and schema. */
export interface AppendTarget {
  readonly catalog: string;
  readonly schema: string;
  readonly table: string;
}

/**
 * Appends rows to a table with DuckDB's appender, a data chunk at a time (#204). Nothing goes through SQL text, so a page
 * of rows costs no parsing: 1024 rows with an ARRAY column of 768 numbers take milliseconds, where the same numbers as
 * literals take the parser seconds. The values of a row follow the columns of the table; a row of another width is refused.
 */
export async function appendRows(
  engine: Pick<Engine, 'DuckDBDataChunk' | 'arrayValue' | 'listValue' | 'DuckDBTypeId'>,
  connection: Pick<Duckdb.DuckDBConnection, 'createAppender'>,
  target: AppendTarget,
  rows: readonly (readonly AppendValue[])[],
): Promise<void> {
  if (rows.length === 0) return;
  try {
    await appendChunks(engine, connection, target, rows);
  } catch (cause) {
    throw new Error(`The rows could not be written to ${target.table}: ${messageOf(cause)}`, { cause });
  }
}

/** The appender of the table, fed one data chunk after the other. */
async function appendChunks(
  engine: Pick<Engine, 'DuckDBDataChunk' | 'arrayValue' | 'listValue' | 'DuckDBTypeId'>,
  connection: Pick<Duckdb.DuckDBConnection, 'createAppender'>,
  target: AppendTarget,
  rows: readonly (readonly AppendValue[])[],
): Promise<void> {
  const appender = await connection.createAppender(target.table, target.schema, target.catalog);
  try {
    const types = Array.from({ length: appender.columnCount }, (_, column) => appender.columnType(column));
    const wrong = rows.findIndex((row) => row.length !== types.length);
    if (wrong >= 0) {
      throw new Error(
        `Row ${wrong + 1} has ${rows[wrong]?.length} values, but ${target.table} has ${types.length} columns.`,
      );
    }
    for (let start = 0; start < rows.length; start += CHUNK_ROWS) {
      const part = rows.slice(start, start + CHUNK_ROWS);
      const chunk = engine.DuckDBDataChunk.create(types, part.length);
      chunk.setColumns(
        types.map((type, column) => part.map((row) => duckdbValue(engine, row[column] ?? null, type))),
      );
      appender.appendDataChunk(chunk);
    }
    appender.flushSync();
  } finally {
    appender.closeSync();
  }
}

/** The value as DuckDB's chunk takes it for a column of `type`: numbers of an array as its items, a whole number as BIGINT. */
function duckdbValue(
  engine: Pick<Engine, 'arrayValue' | 'listValue' | 'DuckDBTypeId'>,
  value: AppendValue,
  type: Duckdb.DuckDBType,
): Duckdb.DuckDBValue {
  const { DuckDBTypeId } = engine;
  if (
    value === null ||
    typeof value === 'string' ||
    typeof value === 'boolean' ||
    typeof value === 'bigint'
  ) {
    return value;
  }
  if (typeof value !== 'number') {
    if (type.typeId === DuckDBTypeId.ARRAY) {
      // The chunk itself would cut a longer array and fill a shorter one with NULL, without a word.
      const { length } = type;
      if (value.length !== length) {
        throw new Error(`An array of ${value.length} numbers does not fit a column of ${type.toString()}.`);
      }
      return engine.arrayValue([...value]);
    }
    if (type.typeId === DuckDBTypeId.LIST) return engine.listValue([...value]);
    throw new Error(`Numbers of an array need an ARRAY or LIST column, not ${type.toString()}.`);
  }
  const whole =
    type.typeId === DuckDBTypeId.BIGINT ||
    type.typeId === DuckDBTypeId.UBIGINT ||
    type.typeId === DuckDBTypeId.HUGEINT ||
    type.typeId === DuckDBTypeId.UHUGEINT;
  return whole ? BigInt(value) : value;
}
