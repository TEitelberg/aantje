import { qualifiedName } from '../catalog/ddl';
import type { DatabaseFiguresReader, DatabaseTable, StorageSegments } from '../catalog/figures';
import { collator } from '../order';
import type { Query } from './catalog';
import { textOrNull } from './catalog';

// The figures of the Database Dashboard (#556), from DuckDB's own functions on a connection of the shared database. No
// view is bound and no row of a table is read: `pragma_storage_info` lists the segments that DuckDB keeps.

const number = (value: unknown): number => Number(value ?? 0);

export function figuresReader(query: Query, own: string): DatabaseFiguresReader {
  return {
    async read() {
      const [[size], [engine], tables, [counts]] = await Promise.all([
        query(
          'SELECT block_size, total_blocks, used_blocks, free_blocks FROM pragma_database_size() WHERE database_name = ?',
          [own],
        ),
        query(
          "SELECT version() AS version, (SELECT sum(memory_usage_bytes) FROM duckdb_memory()) AS memory, current_setting('memory_limit') AS memory_limit",
        ),
        query(
          `SELECT schema_name, table_name, estimated_size, column_count, index_count, has_primary_key, comment
           FROM duckdb_tables() WHERE database_name = ? AND NOT temporary`,
          [own],
        ),
        query(
          `SELECT
             (SELECT count(*) FROM duckdb_views() WHERE database_name = ? AND NOT internal AND NOT temporary) AS views,
             (SELECT count(DISTINCT (schema_name, function_name)) FROM duckdb_functions()
              WHERE database_name = ? AND NOT internal AND function_type IN ('macro', 'table_macro')) AS macros,
             (SELECT count(*) FROM duckdb_indexes() WHERE database_name = ?) AS indexes,
             (SELECT count(*) FROM duckdb_constraints() WHERE database_name = ? AND constraint_type <> 'NOT NULL') AS constraints,
             (SELECT count(*) FROM duckdb_sequences() WHERE database_name = ? AND NOT temporary) AS sequences`,
          [own, own, own, own, own],
        ),
      ]);
      return {
        version: String(engine?.version ?? ''),
        blockSize: number(size?.block_size),
        totalBlocks: number(size?.total_blocks),
        usedBlocks: number(size?.used_blocks),
        freeBlocks: number(size?.free_blocks),
        memoryBytes: number(engine?.memory),
        memoryLimit: String(engine?.memory_limit ?? ''),
        tables: tables
          .map((row): DatabaseTable => ({
            schema: String(row.schema_name),
            name: String(row.table_name),
            rows: number(row.estimated_size),
            columns: number(row.column_count),
            indexes: number(row.index_count),
            primaryKey: row.has_primary_key === true,
            comment: textOrNull(row.comment),
          }))
          .toSorted(
            (a, b) =>
              b.rows - a.rows || collator.compare(a.schema, b.schema) || collator.compare(a.name, b.name),
          ),
        views: number(counts?.views),
        macros: number(counts?.macros),
        indexes: number(counts?.indexes),
        constraints: number(counts?.constraints),
        sequences: number(counts?.sequences),
      };
    },
    async storage(schema, table) {
      const found = await query(
        'SELECT 1 FROM duckdb_tables() WHERE database_name = ? AND schema_name = ? AND table_name = ?',
        [own, schema, table],
      );
      if (found.length === 0) return undefined;
      const rows = await query(
        `SELECT column_name, segment_type, compression, count(*) AS segments, sum(count) AS rows,
                count(DISTINCT block_id) FILTER (WHERE block_id >= 0) AS blocks, bool_or(has_updates) AS updated
         FROM pragma_storage_info(?) WHERE segment_type <> 'VALIDITY'
         GROUP BY ALL ORDER BY min(column_id), segment_type, compression`,
        [qualifiedName(own, schema, table)],
      );
      return rows.map((row): StorageSegments => ({
        column: String(row.column_name),
        type: String(row.segment_type),
        compression: String(row.compression),
        segments: number(row.segments),
        rows: number(row.rows),
        blocks: number(row.blocks),
        updated: row.updated === true,
      }));
    },
  };
}
