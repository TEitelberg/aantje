// What a DuckDB database without DuckLake tells about itself for its Database Dashboard (#556): DuckDB's own figures of
// its file, its memory and its objects, and the segments of one table.

export interface DatabaseFiguresReader {
  /** The figures of the database as DuckDB tells them now. */
  read(): Promise<DatabaseFigures>;
  /** The segments of a table by column, type and compression (`pragma_storage_info`); undefined when it is not there. */
  storage(schema: string, table: string): Promise<StorageSegments[] | undefined>;
}

export interface DatabaseFigures {
  /** `version()`: `v2.0.1`. */
  readonly version: string;
  /** `pragma_database_size()` of the database; 0 blocks in memory. */
  readonly blockSize: number;
  readonly totalBlocks: number;
  readonly usedBlocks: number;
  readonly freeBlocks: number;
  /** `duckdb_memory()`: what the whole DuckDB of the connection holds in memory, the attached databases included. */
  readonly memoryBytes: number;
  /** DuckDB's text of `memory_limit`: `75.0 GiB`. */
  readonly memoryLimit: string;
  /** Largest first. */
  readonly tables: readonly DatabaseTable[];
  readonly views: number;
  /** Scalar and table macros, each name once. */
  readonly macros: number;
  readonly indexes: number;
  /** Primary keys, unique keys, foreign keys and checks; NOT NULL is not counted. */
  readonly constraints: number;
  readonly sequences: number;
}

/** A table of `duckdb_tables()`. */
export interface DatabaseTable {
  readonly schema: string;
  readonly name: string;
  /** DuckDB's estimate. */
  readonly rows: number;
  readonly columns: number;
  readonly indexes: number;
  readonly primaryKey: boolean;
  readonly comment: string | null;
}

/** The segments of a column of one type and compression; the validity segments are left out. */
export interface StorageSegments {
  readonly column: string;
  readonly type: string;
  readonly compression: string;
  readonly segments: number;
  readonly rows: number;
  /** The blocks of the file that hold them; 0 in memory and for a constant column. */
  readonly blocks: number;
  /** Whether a segment has updates that are not checkpointed yet. */
  readonly updated: boolean;
}
