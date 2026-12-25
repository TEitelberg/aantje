import { qualifiedName } from '../catalog/ddl';
import type { LakeProfile } from '../connections/profile';
import { MEMORY_LIMIT } from '../data/instance';
import { PREVIEW_LIMIT } from '../data/types';
import type { S3Settings, TableRef } from '../data/types';
import { KIND_LABEL } from '../files/kinds';
import { sourceSelect } from '../files/scripts';
import type { ImportSource } from '../files/scripts';
import { inlineCode } from '../markdown';
import { setCommitMessageCall } from '../sql/commit-message';
import type { CommitMessage } from '../sql/commit-message';
import type { StorageConfig } from '../storage/config';
import {
  importsCell,
  lakeCells,
  lakeSecretsText,
  lakeSignInPackages,
  s3SecretLines,
  s3Variables,
} from './build';
import type { NotebookCell } from './build';
import {
  isRemotePath,
  polarsNeedsGlob,
  polarsPackages,
  polarsReadLines,
  polarsSource,
  polarsStorageCell,
  polarsStorageVariables,
  sourcePath,
} from './polars';
import { pyString } from './python';
import {
  entraStorage,
  notebookSecretName,
  optionalString,
  storageSecretText,
  storageSetupLines,
  storageSignInLines,
  storageVariableNames,
  storageVariables,
} from './storage';

// The notebook of a file or a folder of the Files folder (#561), one of five:
// - explore: DuckDB in memory shows the columns, a summary and the first rows;
// - pandas: DuckDB in memory reads it into a pandas DataFrame;
// - polars: the readers of Polars read it into a Polars DataFrame (polars.ts);
// - database: DuckDB opens the database file of a DuckDB database without DuckLake writable and creates a table;
// - lake: DuckDB attaches the lake writable and creates a table in one snapshot with a commit message.
// DuckDB reads the source with the same SELECT as Script as Import into New Table (src/files/scripts.ts). A remote
// source is read with the storage of the connection, its secret values from environment variables or prompts.

export type FileNotebookTarget =
  | { readonly kind: 'explore' }
  | { readonly kind: 'pandas' }
  | { readonly kind: 'polars' }
  | { readonly kind: 'database'; readonly path: string; readonly table: TableRef }
  | {
      readonly kind: 'lake';
      /** Never carries a password. */
      readonly profile: LakeProfile;
      readonly table: TableRef;
      readonly commit: CommitMessage;
    };

export interface FileNotebookSpec {
  readonly connectionName: string;
  /** The id of the connection: the name of the storage secret. */
  readonly connectionId: string;
  readonly target: FileNotebookTarget;
  readonly source: ImportSource;
  /** The name of the file or folder, for the title. */
  readonly name: string;
  /** The `aantje.s3.*` settings values, never credentials: what a connection without `storage` uses. */
  readonly s3: S3Settings;
  /** The storage of the connection (`effectiveStorage`), without any secret value. */
  readonly storage?: StorageConfig;
  readonly extensionDirectory?: string;
  /** `YYYY-MM-DD`; passed in so that the function stays pure. */
  readonly generatedOn: string;
}

const markdown = (lines: readonly string[]): NotebookCell => ({
  kind: 'markdown',
  language: 'markdown',
  source: lines.join('\n'),
});

const code = (lines: readonly string[]): NotebookCell => ({
  kind: 'code',
  language: 'python',
  source: lines.join('\n'),
});

/** Builds the cells of the notebook of a file or folder. */
export function buildFileNotebook(spec: FileNotebookSpec): NotebookCell[] {
  const { target } = spec;
  switch (target.kind) {
    case 'polars':
      return polarsNotebook(spec);
    case 'lake':
      return lakeNotebook(spec, target);
    default:
      return duckdbNotebook(spec, target);
  }
}

// --- Title -----------------------------------------------------------------------------------------------------------

const WHAT: Readonly<Record<FileNotebookTarget['kind'], (table: string) => string>> = {
  explore: () =>
    'The notebook reads it with DuckDB in memory and shows its columns, a summary and the first rows. It writes nothing.',
  pandas: () => 'The notebook reads it with DuckDB in memory into a pandas DataFrame. It writes nothing.',
  polars: () =>
    'The notebook reads it with the readers of Polars into a Polars DataFrame. It writes nothing.',
  database: (table) =>
    `The notebook opens the database file of the connection with DuckDB, writable, and loads it into the new table ${table}.`,
  lake: (table) =>
    `The notebook attaches the DuckLake catalog of the connection writable with DuckDB and loads it into the new table ${table} of the lake, in one snapshot.`,
};

function sourceLine(source: ImportSource): string {
  if ('file' in source)
    return `- **Source:** the ${KIND_LABEL[source.kind]} file ${inlineCode(source.file)}.`;
  const levels = source.levels?.length ?? 0;
  const where =
    levels === 0
      ? 'on the level of the folder'
      : `in the subfolders of the folder, ${levels === 1 ? 'one level' : `${levels} levels`} down,`;
  return `- **Source:** the files ${inlineCode(`*${source.suffix}`)} ${where} ${inlineCode(source.folder)}.`;
}

function installLine(packages: readonly string[], python311 = false): string {
  const names = packages.map((name) => `\`${name}\``);
  const list = names.length === 1 ? names[0] : `${names.slice(0, -1).join(', ')} and ${names.at(-1)}`;
  return `- **Kernel:** select a Python 3${python311 ? '.11 or newer' : ''} kernel in the Jupyter extension. The first code cell installs ${list}; if the import fails afterwards, restart the kernel and run the cells again from the second code cell.`;
}

function titleCell(
  spec: FileNotebookSpec,
  packages: readonly string[],
  more: readonly string[],
): NotebookCell {
  const { target } = spec;
  const table = 'table' in target ? inlineCode(`${target.table.schema}.${target.table.table}`) : '';
  const kind = 'file' in spec.source ? 'file' : 'folder';
  return markdown([
    `# ${inlineCode(spec.name)}`,
    '',
    `Generated by aantje on ${spec.generatedOn} for the ${kind} ${inlineCode(spec.name)} of the connection ${inlineCode(spec.connectionName)}. ${WHAT[target.kind](table)}`,
    '',
    sourceLine(spec.source),
    installLine(packages, target.kind === 'polars'),
    '- **Run:** run the cells from top to bottom.',
    ...more,
  ]);
}

// The secrets of a remote source, read with the storage of the connection or the `aantje.s3.*` settings.
function remoteSecretsLine(storage: StorageConfig | undefined): string {
  const text =
    storage === undefined
      ? 'S3 credentials come from `AWS_ACCESS_KEY_ID` and `AWS_SECRET_ACCESS_KEY`; a missing one is asked for when an S3 endpoint is configured. '
      : storageSecretText(storage);
  return `- **Secrets:** this notebook stores no secret. ${text}`;
}

// --- DuckDB: explore, pandas, database ---------------------------------------------------------------------------

const sqlComments = (lines: readonly string[]): string[] => lines.map((line) => line.replace(/^-- ?/, '# '));

function duckdbNotebook(
  spec: FileNotebookSpec,
  target: Exclude<FileNotebookTarget, { kind: 'polars' | 'lake' }>,
): NotebookCell[] {
  const remote = isRemotePath(sourcePath(spec.source));
  const entra = remote && entraStorage(spec.storage);
  const packages = [
    'duckdb',
    ...(target.kind === 'pandas' ? ['pandas'] : []),
    ...(entra ? ['azure-identity'] : []),
  ];
  const lock =
    target.kind === 'database'
      ? [
          '- **The file:** DuckDB lets one process write a database file. While the connection is connected in aantje, no other process can open it: disconnect the connection before you run the connection cell, and run the last cell to close the file again.',
        ]
      : [];
  return [
    titleCell(spec, packages, [...(remote ? [remoteSecretsLine(spec.storage)] : []), ...lock]),
    code([`%pip install ${['"duckdb>=2.0.0"', ...packages.slice(1)].join(' ')}`]),
    code(importsCell()),
    code([
      ...(target.kind === 'database'
        ? ['# The DuckDB database file.', `DATABASE_PATH = ${pyString(target.path)}`, '']
        : []),
      ...(remote
        ? [...(spec.storage === undefined ? s3Variables(spec.s3) : storageVariables(spec.storage)), '']
        : []),
      '# Where DuckDB keeps its extensions; None uses the DuckDB default and downloads them on first use.',
      `EXTENSION_DIRECTORY = ${optionalString(spec.extensionDirectory)}`,
    ]),
    ...(entra && spec.storage !== undefined
      ? [
          code([
            '# Microsoft Entra sign-in with a device code: the kernel cannot use the account of VS Code. Open the address that is',
            '# shown, enter the code and sign in with the account that may read the data.',
            'from azure.identity import DeviceCodeCredential',
            '',
            `credential = DeviceCodeCredential(tenant_id=${optionalString(entraStorage(spec.storage) ? spec.storage.tenant : undefined)})`,
            ...storageSignInLines(spec.storage, notebookSecretName(spec.connectionId)),
          ]),
        ]
      : []),
    code(connectLines(spec, target.kind === 'database' ? 'DATABASE_PATH' : undefined, remote)),
    ...dataCells(spec, target),
  ];
}

function connectLines(spec: FileNotebookSpec, database: string | undefined, remote: boolean): string[] {
  const { storage } = spec;
  const secrets = remote
    ? storage === undefined
      ? ['S3_KEY_ID', 'S3_SECRET_KEY']
      : storageVariableNames(storage)
    : [];
  return [
    '# Like the extension: no secrets written to disk, a private temporary directory, a memory limit.',
    "TEMP_DIRECTORY = tempfile.mkdtemp(prefix='aantje-duckdb-')",
    'atexit.register(shutil.rmtree, TEMP_DIRECTORY, ignore_errors=True)',
    `config = {'allow_persistent_secrets': 'false', 'temp_directory': TEMP_DIRECTORY, 'memory_limit': '${MEMORY_LIMIT}'}`,
    'if EXTENSION_DIRECTORY:',
    "    config['extension_directory'] = EXTENSION_DIRECTORY",
    `con = duckdb.connect(${database === undefined ? '' : `${database}, `}config=config)`,
    '',
    ...(remote
      ? storage === undefined
        ? [
            "con.execute('INSTALL httpfs')",
            "con.execute('LOAD httpfs')",
            'use_s3 = bool(S3_ENDPOINT or (S3_KEY_ID and S3_SECRET_KEY))',
            ...s3SecretLines(),
            '',
          ]
        : storageSetupLines(storage, notebookSecretName(spec.connectionId))
      : []),
    ...(spec.source.kind === 'xlsx' ? ["con.execute('INSTALL excel')", "con.execute('LOAD excel')", ''] : []),
    '# Nothing installs or loads an extension on its own any more.',
    "con.execute('SET autoinstall_known_extensions = false')",
    "con.execute('SET autoload_known_extensions = false')",
    ...(secrets.length === 0
      ? []
      : ['', '# The kernel keeps no secrets after the connection is made.', `del ${secrets.join(', ')}`]),
  ];
}

function queryLines(source: ImportSource): string[] {
  const { comment, select } = sourceSelect(source);
  return [...sqlComments(comment), `QUERY = ${pyString(select, true)}`];
}

function dataCells(
  spec: FileNotebookSpec,
  target: Exclude<FileNotebookTarget, { kind: 'polars' | 'lake' }>,
): NotebookCell[] {
  switch (target.kind) {
    case 'explore':
      return [
        markdown([
          '## The data',
          '',
          '`QUERY` reads the source; the cells show its columns with `DESCRIBE`, a summary of each column with `SUMMARIZE`, and the first rows. Edit `QUERY` and run the cells again to filter or join it.',
        ]),
        code([...queryLines(spec.source), "con.sql('DESCRIBE ' + QUERY)"]),
        code(["con.sql('SUMMARIZE ' + QUERY)"]),
        code([`con.sql(QUERY).limit(${PREVIEW_LIMIT})`]),
        markdown([
          '## Next steps',
          '',
          '- Fetch the rows as Python tuples with `con.sql(QUERY).fetchall()`, or as a DataFrame with `con.sql(QUERY).df()` (pandas) or `.pl()` (Polars).',
          "- Write the result into a file with `con.sql(QUERY).write_parquet('result.parquet')` or `.write_csv('result.csv')`.",
        ]),
      ];
    case 'pandas':
      return [
        markdown([
          '## The data',
          '',
          '`QUERY` reads the source, and the cell reads every row into the DataFrame `df`: add a `LIMIT` to `QUERY` for a large source.',
        ]),
        code([...queryLines(spec.source), 'df = con.sql(QUERY).df()', 'df']),
        markdown([
          '## Next steps',
          '',
          '- Look at the columns with `df.dtypes` and `df.describe()`.',
          '- Query the DataFrame with DuckDB: `con.sql("SELECT count(*) FROM df")` reads the variable `df` by its name.',
        ]),
      ];
    case 'database':
      return databaseCells(spec.source, target.table);
  }
}

function loadSql(source: ImportSource, table: string): { comment: string[]; sql: string } {
  const { comment, select } = sourceSelect(source);
  return { comment: sqlComments(comment), sql: `CREATE TABLE ${table} AS\n${select}` };
}

function databaseCells(source: ImportSource, target: TableRef): NotebookCell[] {
  const table = qualifiedName(target.schema, target.table);
  const { comment, sql } = loadSql(source, table);
  return [
    markdown([
      '## Load the data',
      '',
      `\`LOAD_SQL\` creates the table ${inlineCode(`${target.schema}.${target.table}`)} from the source, as **Script as Import into New Table** in the explorer writes it. The table must not exist yet.`,
    ]),
    code([
      ...comment,
      `LOAD_SQL = ${pyString(sql, true)}`,
      'con.execute(LOAD_SQL)',
      `con.sql(${pyString(`SELECT count(*) AS row_count FROM ${table}`)})`,
    ]),
    code(['# Closes the database file, so that aantje can open it again.', 'con.close()']),
    markdown([
      '## Next steps',
      '',
      '- Refresh the connection in the explorer to see the new table.',
      '- Add the rows of another file with `INSERT INTO ... BY NAME SELECT * FROM read_csv(...)` before you close the file.',
    ]),
  ];
}

// --- DuckLake ---------------------------------------------------------------------------------------------------

function lakeNotebook(
  spec: FileNotebookSpec,
  target: Extract<FileNotebookTarget, { kind: 'lake' }>,
): NotebookCell[] {
  const attach = {
    profile: target.profile,
    s3: spec.s3,
    ...(spec.storage === undefined ? {} : { storage: spec.storage }),
    ...(spec.extensionDirectory === undefined ? {} : { extensionDirectory: spec.extensionDirectory }),
    writable: true,
    extensions: spec.source.kind === 'xlsx' ? ['excel'] : [],
  };
  const signIn = lakeSignInPackages(attach);
  const table = `lake.${qualifiedName(target.table.schema, target.table.table)}`;
  const { comment, sql } = loadSql(spec.source, table);
  // A catalog in a DuckDB file has one writer; aantje holds the file while the connection is connected.
  const lock =
    target.profile.kind === 'duckdb'
      ? [
          '- **The catalog file:** DuckDB lets one process write a DuckLake catalog file. While the connection is connected in aantje, no other process can write it: disconnect the connection before you run the connection cell.',
        ]
      : [];
  return [
    titleCell(
      spec,
      ['duckdb', ...(signIn === '' ? [] : ['azure-identity'])],
      [`- **Secrets:** ${lakeSecretsText(attach)}`, ...lock],
    ),
    code([`%pip install "duckdb>=2.0.0"${signIn}`]),
    ...lakeCells(attach),
    markdown([
      '## Load the data',
      '',
      `\`LOAD_SQL\` creates the table ${inlineCode(`${target.table.schema}.${target.table.table}`)} in the lake from the source. The cell runs it in one transaction with the commit message of the snapshot; the table must not exist yet. The lake is attached as \`lake\`.`,
    ]),
    code([
      ...comment,
      `LOAD_SQL = ${pyString(sql, true)}`,
      `COMMIT_MESSAGE = ${pyString(setCommitMessageCall(target.commit, 'lake'))}`,
      "con.execute('BEGIN')",
      'try:',
      '    con.execute(COMMIT_MESSAGE)',
      '    con.execute(LOAD_SQL)',
      "    con.execute('COMMIT')",
      'except duckdb.Error:',
      "    con.execute('ROLLBACK')",
      '    raise',
      `con.sql(${pyString(`SELECT count(*) AS row_count FROM ${table}`)})`,
    ]),
    markdown([
      '## Next steps',
      '',
      '- Refresh the connection in the explorer to see the new table and its snapshot.',
      `- Look at the snapshot with \`con.sql("SELECT * FROM ducklake_snapshots('lake') ORDER BY snapshot_id DESC LIMIT 1")\`.`,
      '- Add the rows of another file with `INSERT INTO ... BY NAME SELECT * FROM read_csv(...)`: each statement outside `BEGIN` and `COMMIT` is a snapshot of its own.',
    ]),
  ];
}

// --- Polars -----------------------------------------------------------------------------------------------------

function polarsNotebook(spec: FileNotebookSpec): NotebookCell[] {
  const { source, storage } = spec;
  const remote = isRemotePath(sourcePath(source));
  const packages = ['polars', ...polarsPackages(source, storage)];
  return [
    titleCell(spec, packages, remote ? [remoteSecretsLine(storage)] : []),
    code([`%pip install ${packages.join(' ')}`]),
    code([
      ...(remote ? ['import getpass', 'import os'] : []),
      ...(polarsNeedsGlob(source) ? ['import glob'] : []),
      ...(remote || polarsNeedsGlob(source) ? [''] : []),
      'import polars as pl',
    ]),
    code([
      `# The ${'file' in source ? 'file' : 'pattern of the files'} that Polars reads.`,
      `SOURCE = ${pyString(polarsSource(source))}`,
      ...(remote ? ['', ...polarsStorageVariables(storage, spec.s3)] : []),
    ]),
    ...(remote ? [code(polarsStorageCell(storage))] : []),
    markdown([
      '## The data',
      '',
      'The cell reads every row into the DataFrame `df`. A scan reads lazily: `frame.head(1000).collect()` reads the first rows only.',
    ]),
    code([
      ...polarsReadLines(source),
      'df = frame.collect() if isinstance(frame, pl.LazyFrame) else frame',
      'df',
    ]),
    markdown([
      '## Next steps',
      '',
      '- Look at the columns with `df.schema` and `df.describe()`.',
      "- Filter and group with expressions, such as `df.group_by('column').len()`.",
      "- Write the result into a file with `df.write_parquet('result.parquet')`.",
    ]),
  ];
}
