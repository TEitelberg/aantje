import { qualifiedName, quoteIdentifier } from '../catalog/ddl';
import type { SnapshotId } from '../catalog/model';
import { allNeeding, checkedScript } from '../ddl-script/check';
import type { CatalogCheck, Tokenize } from '../ddl-script/check';
import { commentName, commentText } from '../ddl-script/names';
import { createLines, tableDdl } from '../ddl-script/table-ddl';
import type { CreatedTable } from '../ddl-script/table-ddl';
import { NOTHING_RUN } from '../restore/text';
import { atVersion } from '../script';
import { formatBytes } from '../shell/numbers';
import { commitMessageLine } from '../sql/commit-message';

// Copy to Connection: the script that copies a table or view of a connection, at the snapshot that its tree shows, into
// a table of another connection or of its own. The document of the target attaches the source read-only, so the rows go
// through DuckDB on this machine, in one transaction. Nothing runs until the user runs the script.

/** `new`: a new table; `replace`: the table of that name made again, its DROP a comment; `append`: the rows added. */
export type CopyMode = 'new' | 'replace' | 'append';

/** A table with what Script as CREATE writes of it and the size of its files, or a view, whose rows make the table. */
export type CopiedRelation =
  | { readonly kind: 'table'; readonly table: CreatedTable; readonly sizeBytes: number }
  | { readonly kind: 'view' };

export interface CopySource {
  readonly connectionName: string;
  readonly schema: string;
  readonly name: string;
  /** Undefined: a DuckDB database without DuckLake (#512), read as it is. */
  readonly snapshot: SnapshotId | undefined;
  readonly relation: CopiedRelation;
}

export interface CopyTarget {
  readonly connectionName: string;
  readonly schema: string;
  readonly name: string;
  /** The schema is not there yet: the script creates it. */
  readonly newSchema: boolean;
  /** The target is a DuckLake: the partitioning and the sort order of the source go before the rows. */
  readonly lake: boolean;
  /**
   * The document belongs to the source, a DuckDB database without DuckLake, whose session has the target lake attached
   * read/write under this alias (#512): the script makes it the default catalog for the copy and the source's after it.
   */
  readonly alias?: string;
}

export interface CopyInput {
  readonly source: CopySource;
  readonly target: CopyTarget;
  readonly mode: CopyMode;
  /**
   * The alias of the source in the session of the document, or its catalog when the target has an `alias`; undefined for
   * a source of the target's own connection.
   */
  readonly sourceAlias: string | undefined;
}

/** A table whose files hold this much or more gets the note that its rows go through this machine. */
export const LARGE_COPY_BYTES = 1024 ** 3;

const connection = (name: string): string => commentText(JSON.stringify(name));

/** `"source_lake"."gold"."sales" AT (VERSION => 412)`: the source at its snapshot. */
const sourceRelation = ({ source, sourceAlias }: CopyInput): string =>
  `${sourceAlias === undefined ? '' : `${quoteIdentifier(sourceAlias)}.`}${qualifiedName(source.schema, source.name)}${atVersion(source.snapshot)}`;

const atSnapshot = ({ snapshot }: CopySource): string =>
  snapshot === undefined ? '' : ` at snapshot ${snapshot}`;

function attachedNote({ source, target, sourceAlias }: CopyInput): string[] {
  if (target.alias !== undefined) {
    return [
      `-- The session of this document has the target connection ${connection(target.connectionName)} attached read/write as ${quoteIdentifier(target.alias)}, with its credentials; the script names no credential. USE makes it the default catalog for the copy. Refresh ${connection(target.connectionName)} in the explorer after the COMMIT.`,
    ];
  }
  return sourceAlias === undefined
    ? []
    : [
        `-- The session of this document has the source connection ${connection(source.connectionName)} attached read-only as ${quoteIdentifier(sourceAlias)}, with its credentials; the script names no credential.`,
      ];
}

function header(input: CopyInput): string[] {
  const { source, target, mode } = input;
  const from = `the ${source.relation.kind} ${commentName(source.schema, source.name)} of ${connection(source.connectionName)}${atSnapshot(source)}`;
  const into = `${commentName(target.schema, target.name)} of ${connection(target.connectionName)}`;
  const what = {
    new: `Copies ${from} into the new table ${into}.`,
    replace: `Replaces the table ${into} with ${from}.`,
    append: `Appends the rows of ${from} to the table ${into}.`,
  }[mode];
  return [`-- ${what} ${NOTHING_RUN}`, ...attachedNote(input), ...largeNote(source)];
}

function largeNote({ relation, snapshot }: CopySource): string[] {
  if (relation.kind !== 'table' || snapshot === undefined || relation.sizeBytes < LARGE_COPY_BYTES) return [];
  return [
    `-- The table holds ${formatBytes(relation.sizeBytes)} of files at snapshot ${snapshot}. Its rows go through DuckDB on this machine: read from the storage of the source and written to the storage of the target. Sync to Iceberg... copies a table into an Iceberg catalog and later only what changed.`,
  ];
}

// The table of Script as CREATE under the target's name, with its partitioning and sort order where the target is a
// DuckLake and its comments, then its rows: the files are written with the layout from the start.
function tableLines(input: CopyInput, table: CreatedTable, insert: string, check: CatalogCheck): string[] {
  const { target } = input;
  const layout = target.lake ? {} : { partitioning: undefined, sortOrder: undefined };
  const state = { ...table.state, ...layout, name: target.name };
  const ddl = tableDdl(target.schema, { state, options: target.lake ? table.options : [] }, check);
  // The rows need the table: when its CREATE TABLE stays a comment, so does the INSERT.
  return [...createLines(ddl), ...(ddl.live ? [insert] : allNeeding([insert]))];
}

function bodyLines(input: CopyInput, check: CatalogCheck): string[] {
  const { source, target, mode } = input;
  const into = qualifiedName(target.schema, target.name);
  const insert = `INSERT INTO ${into}\nSELECT * FROM ${sourceRelation(input)};`;
  if (mode === 'append') {
    return [
      '-- The rows go in by the position of their columns, which must be those of the source in its order; INSERT INTO ... BY NAME matches them by name instead.',
      insert,
    ];
  }
  const before = [
    ...(target.newSchema ? [`CREATE SCHEMA ${quoteIdentifier(target.schema)};`] : []),
    ...(mode === 'replace'
      ? [
          '-- To replace the table, remove the "-- " in front of its DROP: it drops the table with its rows, and the statements below create it again.',
          `-- DROP TABLE ${into};`,
        ]
      : []),
  ];
  if (source.relation.kind === 'view') {
    return [...before, `CREATE TABLE ${into} AS\nSELECT * FROM ${sourceRelation(input)};`];
  }
  return [...before, ...tableLines(input, source.relation.table, insert, check)];
}

/** The script of Copy to Connection, in one transaction; DuckDB's tokenizer checks it, nothing runs. */
export function copyTableScript(input: CopyInput, tokenize: Tokenize): Promise<string> {
  const { source, target, sourceAlias } = input;
  // Only a DuckLake keeps a commit message.
  const message = target.lake
    ? [
        commitMessageLine(
          `Copy of ${commentName(source.schema, source.name)} of ${commentText(source.connectionName)}${atSnapshot(source)}`,
          target.alias,
        ),
      ]
    : [];
  const [use, back] =
    target.alias === undefined || sourceAlias === undefined
      ? [[], []]
      : [[`USE ${quoteIdentifier(target.alias)};`], [`USE ${quoteIdentifier(sourceAlias)};`]];
  return checkedScript(
    (check) => [
      ...header(input),
      '',
      ...use,
      'BEGIN TRANSACTION;',
      ...message,
      ...bodyLines(input, check),
      'COMMIT;',
      ...back,
    ],
    tokenize,
  );
}
