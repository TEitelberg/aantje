import type { DatabaseFigures, DatabaseTable, StorageSegments } from '../catalog/figures';
import { count, formatBytes, percent, plural } from '../shell/numbers';
import type { Card, Severity } from '../shell/model';
import type { PagedColumn, PagedRow } from '../shell/paged-table';
import { reportHeading } from '../shell/report-heading';

// The Database Dashboard of a DuckDB database without DuckLake (#556): what the page, the document and the actions share.

export const DATABASE_DASHBOARD_HEADING = reportHeading('Database Dashboard');

/** What the extension sends to the page. */
export interface DatabaseDashboardData {
  readonly connection: string;
  /** ISO 8601 UTC. */
  readonly readAt: string;
  /** The name of the database file; null in memory. */
  readonly file: string | null;
  /** The write-ahead log next to the file, as the file system shows it; 0 without one, absent in memory. */
  readonly walBytes?: number;
  readonly readOnly: boolean;
  readonly figures: DatabaseFigures;
  /** The segments of the table that was picked on the page. */
  readonly storage?: {
    readonly schema: string;
    readonly table: string;
    readonly segments: readonly StorageSegments[];
  };
}

/** A file with this share of its blocks free, and at least this many bytes free, is worth a word. */
export const FREE = { share: 0.25, bytes: 16 * 1024 * 1024 } as const;

export interface DatabaseFinding {
  readonly severity: Exclude<Severity, 'ok'> | 'info';
  readonly title: string;
  readonly detail: string;
  /** The finding offers the CHECKPOINT script. */
  readonly checkpoint?: true;
}

const bytesOf = (figures: DatabaseFigures, blocks: number): number => blocks * figures.blockSize;

export const tableName = (table: Pick<DatabaseTable, 'schema' | 'name'>): string =>
  `${table.schema}.${table.name}`;

export function databaseFindings(data: DatabaseDashboardData): DatabaseFinding[] {
  const { figures } = data;
  const findings: DatabaseFinding[] = [];
  const free = bytesOf(figures, figures.freeBlocks);
  const total = bytesOf(figures, figures.totalBlocks);
  if (total > 0 && free >= FREE.bytes && free / total >= FREE.share) {
    findings.push({
      severity: 'info',
      title: `${percent(free / total)} of the database file is free`,
      detail: `${formatBytes(free)} of ${formatBytes(total)} are free blocks, left by deleted rows and dropped tables. DuckDB reuses them for new data; the file does not shrink by itself. Save Database As... on the connection writes a copy without them.`,
    });
  }
  if ((data.walBytes ?? 0) > 0 && !data.readOnly) {
    findings.push({
      severity: 'info',
      title: 'The write-ahead log holds changes',
      detail: `${formatBytes(data.walBytes ?? 0)} of changes are in the write-ahead log next to the file and not yet in the file. DuckDB moves them at a checkpoint: by itself when the log grows past checkpoint_threshold and when the database closes, or with CHECKPOINT.`,
      checkpoint: true,
    });
  }
  return findings;
}

/** The key figures of the page and the facts of the document. */
export function databaseCards(data: DatabaseDashboardData): Card[] {
  const { figures } = data;
  const rows = figures.tables.reduce((sum, table) => sum + table.rows, 0);
  const [largest] = figures.tables;
  const total = bytesOf(figures, figures.totalBlocks);
  const objects = (label: string, value: number): Card => ({ label, value: count(value), severity: 'ok' });
  return [
    data.file === null
      ? { label: 'Database', value: 'in memory', detail: `DuckDB ${figures.version}`, severity: 'ok' }
      : { label: 'Database', value: formatBytes(total), detail: `DuckDB ${figures.version}`, severity: 'ok' },
    ...(data.file === null
      ? []
      : [
          {
            label: 'Free blocks',
            value: formatBytes(bytesOf(figures, figures.freeBlocks)),
            detail: `${plural(figures.freeBlocks, 'block', 'blocks')} of ${formatBytes(figures.blockSize)}${total > 0 ? `, ${percent(bytesOf(figures, figures.freeBlocks) / total)}` : ''}`,
            severity: 'ok',
          } as const,
          {
            label: 'Write-ahead log',
            value: (data.walBytes ?? 0) > 0 ? formatBytes(data.walBytes ?? 0) : 'empty',
            severity: 'ok',
          } as const,
        ]),
    {
      label: 'Memory',
      value: formatBytes(figures.memoryBytes),
      detail: `limit ${figures.memoryLimit}`,
      hint: 'What the DuckDB of the connection holds in memory, the databases attached to it included',
      severity: 'ok',
    },
    { label: 'Tables', value: count(figures.tables.length), detail: `${count(rows)} rows`, severity: 'ok' },
    largest
      ? {
          label: 'Largest table',
          value: tableName(largest),
          detail: `${count(largest.rows)} rows`,
          severity: 'ok',
        }
      : { label: 'Largest table', value: 'none', severity: 'ok' },
    objects('Views', figures.views),
    objects('Macros', figures.macros),
    objects('Indexes', figures.indexes),
    objects('Constraints', figures.constraints),
    objects('Sequences', figures.sequences),
  ];
}

const number = (label: string): PagedColumn => ({ label, className: 'number' });

export const TABLE_COLUMNS: readonly PagedColumn[] = [
  { label: 'Table', className: 'name', description: 'A click shows how DuckDB stores the table' },
  number('Rows (estimate)'),
  number('Columns'),
  number('Indexes'),
  { label: 'Primary key' },
  { label: 'Comment' },
];

export const tableCells = (table: DatabaseTable): string[] => [
  count(table.rows),
  count(table.columns),
  count(table.indexes),
  table.primaryKey ? 'yes' : '',
  table.comment ?? '',
];

/** The tables as rows of the page, found by their names and comments; the key is the index in `figures.tables`. */
export const tableRows = (data: DatabaseDashboardData): PagedRow<number>[] =>
  data.figures.tables.map((table, index) => ({
    key: index,
    label: tableName(table),
    cells: tableCells(table),
    search: table.comment ?? '',
  }));

export const STORAGE_HEADINGS = [
  'Column',
  'Type',
  'Compression',
  'Segments',
  'Rows',
  'Blocks',
  'Updates',
] as const;

export const storageCells = (segments: StorageSegments): string[] => [
  segments.column,
  segments.type,
  segments.compression,
  count(segments.segments),
  count(segments.rows),
  count(segments.blocks),
  segments.updated ? 'not checkpointed' : '',
];

/** The notes of the page and the document. */
export function databaseNotes(data: DatabaseDashboardData): string[] {
  return [
    'The rows are DuckDB\u2019s estimate (duckdb_tables). DuckDB does not tell the size of each table; a click on a table shows its segments (pragma_storage_info).',
    ...(data.file === null
      ? [
          'A database in memory has no file: its tables live in the memory of the DuckDB until the connection disconnects.',
        ]
      : []),
  ];
}

/** The script of the finding on the write-ahead log; the SQL editor of the connection opens it and runs nothing. */
export const CHECKPOINT_SCRIPT = [
  '-- Moves the changes of the write-ahead log into the database file. Nothing ran when this document opened.',
  '-- CHECKPOINT waits for the transactions of the other SQL editors of the connection; FORCE CHECKPOINT aborts them.',
  'CHECKPOINT;',
  '',
].join('\n');
