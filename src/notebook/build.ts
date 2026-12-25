import type { SnapshotId } from '../catalog/model';
import { qualifiedName } from '../catalog/ddl';
import { regionOfRdsHost } from '../aws/allow-ip';
import { signsInWithAwsIam, signsInWithEntra } from '../connections/profile';
import type { LakeProfile } from '../connections/profile';
import { firstSchemaQuery } from '../data/attach';
import { MEMORY_LIMIT } from '../data/instance';
import { PREVIEW_LIMIT } from '../data/types';
import type { S3Settings, TableRef } from '../data/types';
import { inlineCode } from '../markdown';
import type { StorageConfig } from '../storage/config';
import { DATA_FRAMES, kernelLine, pyString } from './python';
import type { DataFrameLibrary } from './python';
import {
  entraStorage,
  notebookSecretName,
  optionalString,
  storageExtensionStatements,
  storageSecretText,
  storageSetupLines,
  storageSignInLines,
  storageVariableNames,
  storageVariables,
} from './storage';

export interface NotebookCell {
  readonly kind: 'markdown' | 'code';
  readonly language: 'markdown' | 'python';
  readonly source: string;
}

/**
 * What the cells that attach a lake as `lake` need. The notebook of a table attaches it read-only at a snapshot; the
 * notebook that loads a file into it (#561) attaches it writable.
 */
export interface LakeAttach {
  /** Never carries a password. */
  readonly profile: LakeProfile;
  /** Undefined: the notebook follows the latest snapshot. Not used when `writable`. */
  readonly snapshot?: SnapshotId;
  /** The `aantje.s3.*` settings values, never credentials: what a connection without `storage` uses. */
  readonly s3: S3Settings;
  /**
   * The storage of the connection (`effectiveStorage`), without any secret value. With it the notebook mirrors the
   * secret of the engine and `s3` is ignored; without it the notebook behaves as before (S3 from the settings).
   */
  readonly storage?: StorageConfig;
  readonly extensionDirectory?: string;
  /** Attached without READ_ONLY and without a snapshot, so that the notebook writes into the lake. */
  readonly writable?: boolean;
  /** Extensions that the notebook installs and loads besides those of the catalog and the storage (excel). */
  readonly extensions?: readonly string[];
}

export interface NotebookSpec extends LakeAttach {
  readonly connectionName: string;
  /** The library of the DataFrame of the query cell; pandas when not given (#557). */
  readonly frame?: DataFrameLibrary;
  readonly table: TableRef;
  /** The snapshot the tree showed; informational. */
  readonly shownSnapshot?: SnapshotId;
  /** `YYYY-MM-DD`; passed in so that the function stays pure. */
  readonly generatedOn: string;
}

const KIND_NAMES = {
  postgres: 'PostgreSQL',
  sqlite: 'SQLite',
  duckdb: 'DuckDB',
  quack: 'DuckDB + Quack',
} as const;

// The extensions next to ducklake; Quack sends its requests through httpfs.
const CATALOG_EXTENSIONS: Readonly<Record<LakeProfile['kind'], readonly string[]>> = {
  postgres: ['postgres'],
  sqlite: ['sqlite'],
  duckdb: [],
  quack: ['quack', 'httpfs'],
};

// The variable that holds the password or token; the configuration cell reads it, the connection cell deletes it.
const SECRET_VARIABLES: Readonly<Record<LakeProfile['kind'], string | undefined>> = {
  postgres: 'PG_PASSWORD',
  sqlite: undefined,
  duckdb: undefined,
  quack: 'QUACK_TOKEN',
};

/** Builds the cells of a notebook that queries one table; its attach SQL mirrors `src/data/attach.ts`. */
export function buildNotebook(spec: NotebookSpec): NotebookCell[] {
  const tableName = `${spec.table.schema}.${spec.table.table}`;
  const frame = spec.frame ?? 'pandas';
  return [
    markdown(titleCell(spec, tableName)),
    code([`%pip install "duckdb>=2.0.0" ${DATA_FRAMES[frame].packages}${lakeSignInPackages(spec)}`]),
    ...lakeCells(spec),
    markdown(askCell()),
    code(queryCell(spec.table, frame)),
    markdown(nextStepsCell(spec.profile, frame)),
  ];
}

/** The imports, configuration, sign-in (when needed) and connection cells: afterwards `con` has the lake as `lake`. */
export function lakeCells(attach: LakeAttach): NotebookCell[] {
  const entra = entraSignIn(attach);
  return [
    code(importsCell()),
    code(configurationCell(attach)),
    ...(entra ? [code(signInCell(attach, entra))] : []),
    code(connectCell(attach)),
  ];
}

/** What the first cell installs for the sign-in of the lake besides DuckDB: azure-identity for an Entra sign-in. */
export function lakeSignInPackages(attach: LakeAttach): string {
  return entraSignIn(attach) ? ' azure-identity' : '';
}

/** The sentences of the title cell on the secrets of the lake: where each comes from and when the kernel drops it. */
export function lakeSecretsText(attach: LakeAttach): string {
  return `this notebook stores no password. ${catalogSecretText(attach.profile)}${storageSecretsText(attach)}The connection cell deletes the secrets from the kernel after use, so run the cells from the configuration cell on.`;
}

function markdown(lines: readonly string[]): NotebookCell {
  return { kind: 'markdown', language: 'markdown', source: lines.join('\n') };
}

function code(lines: readonly string[]): NotebookCell {
  return { kind: 'code', language: 'python', source: lines.join('\n') };
}

function titleCell(spec: NotebookSpec, tableName: string): string[] {
  const kind = KIND_NAMES[spec.profile.kind];
  const shown =
    spec.shownSnapshot === undefined ? '' : ` (the explorer showed snapshot ${spec.shownSnapshot})`;
  const snapshot =
    spec.snapshot === undefined
      ? `follows the latest snapshot${shown}`
      : `pinned to snapshot ${spec.snapshot}`;
  const attached = spec.profile.kind === 'quack' ? '' : ' read-only';
  return [
    `# ${inlineCode(tableName)}`,
    '',
    `Generated by aantje on ${spec.generatedOn} for ${inlineCode(tableName)} of the connection ${inlineCode(spec.connectionName)} (${kind} catalog). The notebook attaches the DuckLake catalog${attached} with DuckDB and queries it.`,
    '',
    `- **Snapshot:** ${snapshot}. Change \`SNAPSHOT\` in the configuration cell to read another snapshot.`,
    kernelLine(spec.frame ?? 'pandas'),
    '- **Run:** run the cells from top to bottom, then edit `QUERY` to ask your own question.',
    `- **Secrets:** ${lakeSecretsText(spec)}`,
  ];
}

function catalogSecretText(profile: LakeProfile): string {
  if (profile.kind === 'postgres' && signsInWithAwsIam(profile)) {
    return `The PostgreSQL server takes an IAM token as the password (valid 15 minutes): create one with \`aws rds generate-db-auth-token --hostname ${profile.host} --port ${profile.port} --username ${profile.user}${regionOption(profile.host)}\` and enter it when the configuration cell asks, or set \`PGPASSWORD\`. `;
  }
  if (profile.kind === 'postgres' && !signsInWithEntra(profile)) {
    return 'The PostgreSQL password is read from the environment variable `PGPASSWORD` or asked for when you run the configuration cell. ';
  }
  return profile.kind === 'quack'
    ? 'The token of the Quack server is read from the environment variable `QUACK_TOKEN` or asked for when you run the configuration cell. '
    : '';
}

/** The imports of a notebook that creates DuckDB secrets, with `lit` to quote their values. */
export function importsCell(): string[] {
  return [
    'import atexit',
    'import getpass',
    'import os',
    'import shutil',
    'import tempfile',
    '',
    'import duckdb',
    '',
    '',
    'def lit(value):',
    '    """Quote a value as a SQL string literal."""',
    `    return "'" + str(value).replace("'", "''") + "'"`,
  ];
}

function configurationCell(attach: LakeAttach): string[] {
  const { profile, snapshot, s3, storage, extensionDirectory, writable } = attach;
  return [
    ...catalogVariables(profile),
    '',
    ...(writable
      ? []
      : ['# Snapshot to read; None follows the latest snapshot.', `SNAPSHOT = ${snapshot ?? 'None'}`, '']),
    ...(storage === undefined ? s3Variables(s3) : storageVariables(storage)),
    '',
    '# Where DuckDB keeps its extensions; None uses the DuckDB default and downloads them on first use.',
    `EXTENSION_DIRECTORY = ${optionalString(extensionDirectory)}`,
  ];
}

/** The configuration lines of the `aantje.s3.*` settings and the S3 credentials of the environment. */
export function s3Variables(s3: S3Settings): string[] {
  return [
    '# S3: only needed when the data files of the table are stored on S3.',
    '# AWS without an endpoint: set the environment variables, or assign S3_KEY_ID and S3_SECRET_KEY with getpass.getpass().',
    `S3_ENDPOINT = ${optionalString(s3.endpoint)}`,
    `S3_REGION = ${optionalString(s3.region)}`,
    `S3_URL_STYLE = ${optionalString(s3.urlStyle)}`,
    "S3_KEY_ID = os.environ.get('AWS_ACCESS_KEY_ID')",
    "S3_SECRET_KEY = os.environ.get('AWS_SECRET_ACCESS_KEY')",
    'if S3_ENDPOINT and not S3_KEY_ID:',
    "    S3_KEY_ID = getpass.getpass('S3 access key id: ')",
    'if S3_ENDPOINT and not S3_SECRET_KEY:',
    "    S3_SECRET_KEY = getpass.getpass('S3 secret access key: ')",
  ];
}

function catalogVariables(profile: LakeProfile): string[] {
  if (signsInWithEntra(profile)) {
    return catalogVariablesOf(profile).map((line) =>
      line.startsWith('PG_PASSWORD = ') ? 'PG_PASSWORD = None  # the sign-in cell sets a token' : line,
    );
  }
  return catalogVariablesOf(profile);
}

function catalogVariablesOf(profile: LakeProfile): string[] {
  if (profile.kind === 'quack') {
    return [
      '# DuckLake catalog (DuckDB + Quack server).',
      `QUACK_HOST = ${pyString(profile.host)}`,
      `QUACK_PORT = ${profile.port}`,
      "QUACK_TOKEN = os.environ.get('QUACK_TOKEN') or getpass.getpass('Quack token: ')",
      `QUACK_TLS = ${profile.ssl ? 'True' : 'False'}`,
      '# SHA-256 fingerprint of the server certificate; None checks it against the system trust store.',
      `QUACK_FINGERPRINT = ${optionalString(profile.ssl ? profile.fingerprint : undefined)}`,
    ];
  }
  if (profile.kind !== 'postgres') {
    return [
      `# DuckLake catalog (${KIND_NAMES[profile.kind]} file).`,
      `CATALOG_PATH = ${pyString(profile.path)}`,
    ];
  }
  return [
    '# DuckLake catalog (PostgreSQL).',
    `PG_HOST = ${pyString(profile.host)}`,
    `PG_PORT = ${profile.port}`,
    `PG_DATABASE = ${pyString(profile.database)}`,
    `PG_USER = ${pyString(profile.user)}`,
    "PG_PASSWORD = os.environ.get('PGPASSWORD') or getpass.getpass('PostgreSQL password: ')",
    `PG_SSL = ${profile.ssl === true ? 'True' : 'False'}`,
    `PG_METADATA_SCHEMA = ${optionalString(profile.metadataSchema)}`,
  ];
}

function connectCell({ profile, storage, writable, extensions: more = [] }: LakeAttach): string[] {
  const secret = SECRET_VARIABLES[profile.kind];
  const storageStatements = storage === undefined ? [] : storageExtensionStatements(storage).all;
  const catalogExtensions = CATALOG_EXTENSIONS[profile.kind].filter(
    (name) => !storageStatements.includes(`LOAD ${name}`),
  );
  const extensions = ['ducklake', ...catalogExtensions, ...more].map((name) => pyString(name)).join(', ');
  return [
    '# Like the extension: no secrets written to disk, a private temporary directory, a memory limit.',
    "TEMP_DIRECTORY = tempfile.mkdtemp(prefix='aantje-duckdb-')",
    'atexit.register(shutil.rmtree, TEMP_DIRECTORY, ignore_errors=True)',
    `config = {'allow_persistent_secrets': 'false', 'temp_directory': TEMP_DIRECTORY, 'memory_limit': '${MEMORY_LIMIT}'}`,
    'if EXTENSION_DIRECTORY:',
    "    config['extension_directory'] = EXTENSION_DIRECTORY",
    'con = duckdb.connect(config=config)',
    '',
    ...(storage === undefined
      ? [
          'use_s3 = bool(S3_ENDPOINT or (S3_KEY_ID and S3_SECRET_KEY))',
          `extensions = [${extensions}]`,
          "if use_s3 and 'httpfs' not in extensions:",
          "    extensions.append('httpfs')",
          'for extension in extensions:',
          "    con.execute('INSTALL ' + extension)",
          "    con.execute('LOAD ' + extension)",
          '',
          ...s3SecretLines(),
        ]
      : [
          `extensions = [${extensions}]`,
          'for extension in extensions:',
          "    con.execute('INSTALL ' + extension)",
          "    con.execute('LOAD ' + extension)",
          ...storageSetupLines(storage, notebookSecretName(profile.id)),
        ]),
    ...(profile.kind === 'postgres' ? postgresSecretLines() : []),
    ...(profile.kind === 'quack' ? quackSecretLines() : []),
    '',
    ...attachLines(profile, writable === true),
    '# After the ATTACH nothing installs or loads an extension on its own any more.',
    "con.execute('SET autoinstall_known_extensions = false')",
    "con.execute('SET autoload_known_extensions = false')",
    ...useLakeLines(),
    ...deleteLines([
      ...(secret ? [secret] : []),
      ...(storage === undefined ? ['S3_KEY_ID', 'S3_SECRET_KEY'] : storageVariableNames(storage)),
    ]),
  ];
}

function deleteLines(names: readonly string[]): string[] {
  return names.length === 0
    ? []
    : ['', '# The kernel keeps no secrets after the connection is made.', `del ${names.join(', ')}`];
}

// `USE lake` fails for a lake without the schema `main`; its first schema becomes the default then, as in the SQL editor.
function useLakeLines(): string[] {
  return [
    'try:',
    "    con.execute('USE lake')",
    'except duckdb.Error:',
    `    first = con.execute(${pyString(firstSchemaQuery())}).fetchone()`,
    '    if first is None:',
    '        raise',
    `    con.execute('USE lake."' + first[0].replace('"', '""') + '"')`,
  ];
}

function quackSecretLines(): string[] {
  return [
    "QUACK_URI = 'quack:' + QUACK_HOST + ':' + str(QUACK_PORT)",
    "con.execute('CREATE OR REPLACE TEMPORARY SECRET aantje_quack (TYPE quack, TOKEN ' + lit(QUACK_TOKEN) + ', SCOPE ' + lit(QUACK_URI) + ')')",
    '',
  ];
}

/** The lines that create the S3 secret of the `aantje.s3.*` settings when `use_s3` is set. */
export function s3SecretLines(): string[] {
  return [
    'if use_s3:',
    '    s3 = []',
    '    if S3_KEY_ID and S3_SECRET_KEY:',
    "        s3.append('KEY_ID ' + lit(S3_KEY_ID))",
    "        s3.append('SECRET ' + lit(S3_SECRET_KEY))",
    '    if S3_REGION:',
    "        s3.append('REGION ' + lit(S3_REGION))",
    '    if S3_ENDPOINT:',
    '        endpoint = S3_ENDPOINT',
    '        use_ssl = None',
    "        if endpoint.lower().startswith(('http://', 'https://')):",
    "            use_ssl = endpoint.lower().startswith('https')",
    "            endpoint = endpoint.split('://', 1)[1]",
    "        s3.append('ENDPOINT ' + lit(endpoint.rstrip('/')))",
    '        if use_ssl is not None:',
    "            s3.append('USE_SSL ' + ('true' if use_ssl else 'false'))",
    '        del endpoint, use_ssl',
    '    if S3_URL_STYLE:',
    "        s3.append('URL_STYLE ' + lit(S3_URL_STYLE))",
    "    con.execute('CREATE OR REPLACE SECRET aantje_s3 (TYPE s3, ' + ', '.join(s3) + ')')",
    '    del s3',
  ];
}

function postgresSecretLines(): string[] {
  return [
    "pg = ['HOST ' + lit(PG_HOST), 'PORT ' + str(PG_PORT), 'DATABASE ' + lit(PG_DATABASE), 'USER ' + lit(PG_USER)]",
    'if PG_PASSWORD:',
    "    pg.append('PASSWORD ' + lit(PG_PASSWORD))",
    'if PG_SSL:',
    '    pg.append("SSLMODE \'verify-full\'")',
    '    pg.append("SSLROOTCERT \'system\'")',
    'else:',
    '    pg.append("SSLMODE \'disable\'")',
    "con.execute('CREATE OR REPLACE SECRET aantje_pg (TYPE postgres, ' + ', '.join(pg) + ')')",
    'del pg',
    '',
  ];
}

function attachLines(profile: LakeProfile, writable: boolean): string[] {
  if (writable) {
    return writableAttachLines(profile);
  }
  const options =
    profile.kind === 'postgres'
      ? [
          "options = ['READ_ONLY', \"META_SECRET 'aantje_pg'\"]",
          'if PG_METADATA_SCHEMA:',
          "    options.append('METADATA_SCHEMA ' + lit(PG_METADATA_SCHEMA))",
        ]
      : profile.kind === 'quack'
        ? [
            "options = ['CREATE_IF_NOT_EXISTS false', 'META_DISABLE_SSL ' + ('false' if QUACK_TLS else 'true')]",
            'if QUACK_TLS and QUACK_FINGERPRINT:',
            "    options.append('META_SSL_FINGERPRINT ' + lit(QUACK_FINGERPRINT))",
          ]
        : ["options = ['READ_ONLY']"];
  return [
    ...options,
    'if SNAPSHOT is not None:',
    "    options.append('SNAPSHOT_VERSION ' + str(SNAPSHOT))",
    `con.execute('ATTACH ' + lit(${attachTarget(profile)}) + ' AS lake (' + ', '.join(options) + ')')`,
  ];
}

function attachTarget(profile: LakeProfile): string {
  return profile.kind === 'postgres'
    ? "'ducklake:postgres:'"
    : profile.kind === 'quack'
      ? "'ducklake:' + QUACK_URI"
      : profile.kind === 'sqlite'
        ? "'ducklake:sqlite:' + CATALOG_PATH"
        : "'ducklake:' + CATALOG_PATH";
}

// Without READ_ONLY and without a snapshot, which would make the lake read-only; a catalog file takes no option.
function writableAttachLines(profile: LakeProfile): string[] {
  const options =
    profile.kind === 'postgres'
      ? [
          'options = ["META_SECRET \'aantje_pg\'"]',
          'if PG_METADATA_SCHEMA:',
          "    options.append('METADATA_SCHEMA ' + lit(PG_METADATA_SCHEMA))",
        ]
      : profile.kind === 'quack'
        ? [
            "options = ['CREATE_IF_NOT_EXISTS false', 'META_DISABLE_SSL ' + ('false' if QUACK_TLS else 'true')]",
            'if QUACK_TLS and QUACK_FINGERPRINT:',
            "    options.append('META_SSL_FINGERPRINT ' + lit(QUACK_FINGERPRINT))",
          ]
        : ['options = []'];
  return [
    ...options,
    `con.execute('ATTACH ' + lit(${attachTarget(profile)}) + ' AS lake' + (' (' + ', '.join(options) + ')' if options else ''))`,
  ];
}

function askCell(): string[] {
  return [
    '## Ask your question',
    '',
    `Edit \`QUERY\` and run the cell again. The cell starts with the same statement as **Select Top 1000 Rows** in the explorer (\`LIMIT ${PREVIEW_LIMIT}\`); DuckDB has no \`TOP\`. The catalog is attached as \`lake\`, so tables are addressed as \`lake."schema"."table"\`; the name of a schema can be the same as the name of a catalog, and the prefix keeps the statement unambiguous.`,
  ];
}

function queryCell(table: TableRef, frame: DataFrameLibrary): string[] {
  const query = `SELECT * FROM lake.${qualifiedName(table.schema, table.table)} LIMIT ${PREVIEW_LIMIT}`;
  return [`QUERY = ${pyString(query, true)}`, `con.sql(QUERY).${DATA_FRAMES[frame].method}()`];
}

function nextStepsCell(profile: LakeProfile, frame: DataFrameLibrary): string[] {
  // DuckDB 2.0.0 accepted READ_ONLY for Quack without enforcing it, and DuckDB 2.0.1 refuses it, so a Quack lake is
  // attached without it.
  const readOnly =
    profile.kind === 'quack'
      ? 'A Quack catalog is not attached read-only: what the token may change is decided by the server.'
      : 'The catalog is attached read-only, so the notebook cannot change it.';
  return [
    '## Next steps',
    '',
    `- Change \`QUERY\` and run the cell again. ${readOnly}`,
    '- Print the result as text with `con.sql(QUERY).show()` or fetch it as Python tuples with `con.sql(QUERY).fetchall()`.',
    `- Time travel: set \`SNAPSHOT\` in the configuration cell and run the cells from there on. List the snapshots with \`con.sql("SELECT * FROM ducklake_snapshots('lake')").${DATA_FRAMES[frame].method}()\`.`,
  ];
}

// The sign-in of the catalog and the storage; the storage lines come from storage.ts.

const POSTGRES_SCOPE = 'https://ossrdbms-aad.database.windows.net/.default';

interface EntraSignIn {
  /** The storage is read with the token. */
  readonly storage: boolean;
  /** The PostgreSQL password is a token. */
  readonly postgres: boolean;
  readonly tenant: string | undefined;
}

// The kernel cannot receive the token of the VS Code account, so an Entra sign-in asks for a device code.
function entraSignIn({ profile, storage }: LakeAttach): EntraSignIn | undefined {
  const forStorage = entraStorage(storage);
  const postgres = signsInWithEntra(profile);
  if (!forStorage && !postgres) {
    return undefined;
  }
  const tenant =
    (entraStorage(storage) ? storage.tenant : undefined) ??
    (profile.kind === 'postgres' ? profile.azureTenant : undefined);
  return { storage: forStorage, postgres, tenant };
}

function signInCell(spec: LakeAttach, entra: EntraSignIn): string[] {
  const { storage } = spec;
  return [
    '# Microsoft Entra sign-in with a device code: the kernel cannot use the account of VS Code. Open the address that is',
    '# shown, enter the code and sign in with the account that may read the data. This needs azure-identity (first cell);',
    '# a tenant that blocks the device code flow cannot be used from a notebook.',
    'from azure.identity import DeviceCodeCredential',
    '',
    `credential = DeviceCodeCredential(tenant_id=${optionalString(entra.tenant)})`,
    ...(entra.storage && storage !== undefined
      ? storageSignInLines(storage, notebookSecretName(spec.profile.id))
      : []),
    ...(entra.postgres
      ? [
          '',
          '# The PostgreSQL server takes a token of the same sign-in as the password (valid for about an hour).',
          `PG_PASSWORD = credential.get_token(${pyString(POSTGRES_SCOPE)}).token`,
        ]
      : []),
  ];
}

function storageSecretsText({ storage, profile }: LakeAttach): string {
  const entra = signsInWithEntra(profile)
    ? 'The PostgreSQL server takes a token of your Microsoft sign-in, which the sign-in cell asks for with a device code. '
    : '';
  if (storage === undefined) {
    return `${entra}S3 credentials come from \`AWS_ACCESS_KEY_ID\` and \`AWS_SECRET_ACCESS_KEY\`; a missing one is asked for when an S3 endpoint is configured. `;
  }
  return `${entra}${storageSecretText(storage)}`;
}

/** The region option of `aws rds generate-db-auth-token`, from the host of an RDS endpoint. */
function regionOption(host: string): string {
  const region = regionOfRdsHost(host);
  return region === undefined ? '' : ` --region ${region}`;
}
