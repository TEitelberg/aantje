import type { S3Settings } from '../data/types';
import { foldIdentifier } from '../catalog/ddl';
import { sourcePattern } from '../files/scripts';
import type { FolderLevel, ImportSource } from '../files/scripts';
import type { StorageConfig } from '../storage/config';
import { s3Variables } from './build';
import { pyString } from './python';
import {
  entraStorage,
  optionalString,
  storageVariableNames,
  storageVariables,
  VALUE_VARIABLES,
} from './storage';

// Polars reads a file of the Files folder with its own readers (#561): scan_csv, scan_parquet, scan_ndjson, read_json
// and read_excel (with fastexcel). A remote file is read with `storage_options` and a `credential_provider` that
// mirror the storage of the connection: the same secret values from the same environment variables or prompts, an
// Entra or a credential chain sign-in through azure-identity or boto3. read_json and read_excel read local files only.
// A path is data of whoever writes to the storage: it reaches the notebook only through `pyString`.

/** Where a source lies: on this machine or behind a URL (`s3://`, `az://`, `abfss://`, `r2://`). */
export const isRemotePath = (path: string): boolean => /^[a-z][a-z0-9+.-]*:\/\//i.test(path);

export const sourcePath = (source: ImportSource): string => ('file' in source ? source.file : source.folder);

/** A JSON file that holds one value per line (read with scan_ndjson); the others hold an array or one value. */
const linesJson = (name: string): boolean => /\.(jsonl|ndjson)(\.gz)?$/i.test(name);

/** Why Polars cannot read the source in a notebook, or nothing: read_json and read_excel take no storage options. */
export function polarsRefusal(source: ImportSource): string | undefined {
  if (!isRemotePath(sourcePath(source))) return undefined;
  if (source.kind === 'xlsx') {
    return 'Polars reads Excel files on this machine only. Choose Load with pandas or Explore with DuckDB, which read it with DuckDB.';
  }
  const name = 'file' in source ? source.file : source.suffix;
  if (source.kind === 'json' && !linesJson(name)) {
    return 'Polars reads a JSON file with an array (.json) on this machine only. Choose Load with pandas or Explore with DuckDB, which read it with DuckDB.';
  }
  return undefined;
}

/** What the first cell installs besides polars. */
export function polarsPackages(source: ImportSource, storage: StorageConfig | undefined): string[] {
  const remote = isRemotePath(sourcePath(source));
  return [
    ...(source.kind === 'xlsx' ? ['fastexcel'] : []),
    ...(remote && azureCredential(storage) !== undefined ? ['azure-identity'] : []),
    ...(remote && storage?.kind === 'aws' && storage.signIn === 'chain' ? ['boto3'] : []),
  ];
}

// --- Storage --------------------------------------------------------------------------------------------------------

/** The Azure credential of a sign-in that azure-identity makes; none for a key, a SAS or a connection string. */
function azureCredential(storage: StorageConfig | undefined): string | undefined {
  if (storage?.kind !== 'azure' && storage?.kind !== 'onelake') return undefined;
  const tenant = optionalString(storage.tenant);
  switch (storage.signIn) {
    case 'entra':
      return `DeviceCodeCredential(tenant_id=${tenant})`;
    case 'servicePrincipal':
      return storage.certificatePath === undefined
        ? `ClientSecretCredential(${tenant}, ${optionalString(storage.clientId)}, ${VALUE_VARIABLES.clientSecret})`
        : `CertificateCredential(${tenant}, ${optionalString(storage.clientId)}, ${pyString(storage.certificatePath)})`;
    case 'chain':
      return 'DefaultAzureCredential()';
    default:
      return undefined;
  }
}

const CREDENTIAL_CLASS = /^(\w+)\(/;

/** An S3 endpoint as object_store takes it: with a scheme (https when none is written), without a trailing slash. */
function endpointLines(endpoint: string): string[] {
  const url = (/^https?:\/\//i.test(endpoint) ? endpoint : `https://${endpoint}`).replace(/\/+$/, '');
  return [
    `storage_options['aws_endpoint_url'] = ${pyString(url)}`,
    ...(/^http:\/\//i.test(url) ? ["storage_options['aws_allow_http'] = 'true'"] : []),
  ];
}

function urlStyleLine(style: 'path' | 'vhost' | undefined): string[] {
  return style === undefined
    ? []
    : [`storage_options['aws_virtual_hosted_style_request'] = '${style === 'vhost' ? 'true' : 'false'}'`];
}

const keyLines = (session: boolean): string[] => [
  `storage_options['aws_access_key_id'] = ${VALUE_VARIABLES.keyId}`,
  `storage_options['aws_secret_access_key'] = ${VALUE_VARIABLES.secretKey}`,
  ...(session
    ? [
        `if ${VALUE_VARIABLES.sessionToken}:`,
        `    storage_options['aws_session_token'] = ${VALUE_VARIABLES.sessionToken}`,
      ]
    : []),
];

// The settings of a connection without a storage of its own: S3 with the values of `aantje.s3.*`.
const LEGACY_S3_LINES = [
  'if S3_KEY_ID and S3_SECRET_KEY:',
  "    storage_options['aws_access_key_id'] = S3_KEY_ID",
  "    storage_options['aws_secret_access_key'] = S3_SECRET_KEY",
  'if S3_REGION:',
  "    storage_options['aws_region'] = S3_REGION",
  'if S3_ENDPOINT:',
  "    endpoint = S3_ENDPOINT if '://' in S3_ENDPOINT else 'https://' + S3_ENDPOINT",
  "    storage_options['aws_endpoint_url'] = endpoint.rstrip('/')",
  "    if endpoint.lower().startswith('http://'):",
  "        storage_options['aws_allow_http'] = 'true'",
  '    del endpoint',
  'if S3_URL_STYLE:',
  "    storage_options['aws_virtual_hosted_style_request'] = 'true' if S3_URL_STYLE == 'vhost' else 'false'",
];

// A connection string names the account and a key or a SAS, or the emulator.
const CONNECTION_STRING_LINES = [
  `parts = dict(part.split('=', 1) for part in ${VALUE_VARIABLES.connectionString}.split(';') if '=' in part)`,
  "if parts.get('AccountName'):",
  "    storage_options['account_name'] = parts['AccountName']",
  "if parts.get('AccountKey'):",
  "    storage_options['account_key'] = parts['AccountKey']",
  "if parts.get('SharedAccessSignature'):",
  "    storage_options['sas_token'] = parts['SharedAccessSignature']",
  "if parts.get('UseDevelopmentStorage', '').lower() == 'true':",
  "    storage_options['use_emulator'] = 'true'",
  "if parts.get('BlobEndpoint'):",
  "    storage_options['endpoint'] = parts['BlobEndpoint']",
  "    if parts['BlobEndpoint'].lower().startswith('http://'):",
  "        storage_options['allow_http'] = 'true'",
  'del parts',
];

function optionLines(storage: StorageConfig): string[] {
  switch (storage.kind) {
    case 'aws':
      return [
        ...(storage.region === undefined
          ? []
          : [`storage_options['aws_region'] = ${pyString(storage.region)}`]),
        ...(storage.signIn === 'keys' ? keyLines(true) : []),
      ];
    case 's3':
      return [
        ...keyLines(false),
        ...(storage.accountId === undefined
          ? [
              ...(storage.endpoint === undefined ? [] : endpointLines(storage.endpoint)),
              ...(storage.region === undefined
                ? []
                : [`storage_options['aws_region'] = ${pyString(storage.region)}`]),
              ...urlStyleLine(storage.urlStyle),
            ]
          : // Cloudflare R2: the S3 API of the account, region auto.
            [
              ...endpointLines(`${storage.accountId}.r2.cloudflarestorage.com`),
              "storage_options['aws_region'] = 'auto'",
            ]),
      ];
    case 'azure':
      return [
        `storage_options['account_name'] = ${pyString(storage.account)}`,
        ...(storage.signIn === 'accountKey'
          ? [`storage_options['account_key'] = ${VALUE_VARIABLES.accountKey}`]
          : storage.signIn === 'sas'
            ? [`storage_options['sas_token'] = ${VALUE_VARIABLES.sasToken}`]
            : storage.signIn === 'connectionString'
              ? CONNECTION_STRING_LINES
              : []),
      ];
    case 'onelake':
      return [
        "storage_options['account_name'] = 'onelake'",
        "storage_options['use_fabric_endpoint'] = 'true'",
      ];
  }
}

function providerLines(storage: StorageConfig): string[] {
  const credential = azureCredential(storage);
  if (credential !== undefined) {
    const kind = CREDENTIAL_CLASS.exec(credential)?.[1] ?? 'DefaultAzureCredential';
    return [
      ...(entraStorage(storage)
        ? [
            '# Microsoft Entra sign-in with a device code: the kernel cannot use the account of VS Code. Open the address',
            '# that is shown, enter the code and sign in with the account that may read the data.',
          ]
        : []),
      `from azure.identity import ${kind}`,
      '',
      `credential = ${credential}`,
      "STORAGE['credential_provider'] = pl.CredentialProviderAzure(credential=credential)",
    ];
  }
  if (storage.kind === 'aws' && storage.signIn === 'chain') {
    return [
      '# The credential chain of this machine (boto3): the AWS profile, SSO, the environment or the instance role.',
      `STORAGE['credential_provider'] = pl.CredentialProviderAWS(profile_name=${optionalString(storage.awsProfile)}, region_name=${optionalString(storage.region)})`,
    ];
  }
  return [];
}

/** The configuration lines of the storage: the secret values, as the DuckDB notebooks read them. */
export function polarsStorageVariables(storage: StorageConfig | undefined, s3: S3Settings): string[] {
  return storage === undefined ? s3Variables(s3) : storageVariables(storage);
}

/**
 * The cell that builds `STORAGE`, the keyword arguments of the reader for a remote source: `storage_options` and, for
 * a sign-in that renews its token, a `credential_provider`. It deletes the variables of the secret values after use.
 */
export function polarsStorageCell(storage: StorageConfig | undefined): string[] {
  const secrets = storage === undefined ? ['S3_KEY_ID', 'S3_SECRET_KEY'] : storageVariableNames(storage);
  const provider = storage === undefined ? [] : providerLines(storage);
  return [
    '# The storage: the keyword arguments of the Polars reader.',
    'storage_options = {}',
    ...(storage === undefined ? LEGACY_S3_LINES : optionLines(storage)),
    "STORAGE = {'storage_options': storage_options}",
    ...(provider.length === 0 ? [] : ['', ...provider]),
    ...(secrets.length === 0 ? [] : ['', '# The values are in STORAGE now.', `del ${secrets.join(', ')}`]),
  ];
}

// --- Readers --------------------------------------------------------------------------------------------------------

/** Whether every level is a Hive level with a key of its own, which scan_parquet reads with `hive_partitioning`. */
function hiveOnly(levels: readonly FolderLevel[]): boolean {
  const keys = levels.flatMap(({ key }) => (key === undefined ? [] : [foldIdentifier(key)]));
  return keys.length === levels.length && new Set(keys).size === keys.length;
}

/** The path that Polars reads; an R2 bucket is read through its S3 API. */
export function polarsSource(source: ImportSource): string {
  const pattern = 'file' in source ? source.file : sourcePattern(source);
  return pattern.replace(/^r2:\/\//i, 's3://');
}

/** The keyword arguments after the source: the separator of a TSV file, the storage of a remote one. */
function readerOptions(source: ImportSource, extra: readonly string[]): string {
  const name = 'file' in source ? source.file : source.suffix;
  const options = [
    ...(source.kind === 'csv' && /\.tsv(\.(gz|zst))?$/i.test(name) ? ["separator='\\t'"] : []),
    ...extra,
    ...(isRemotePath(sourcePath(source)) ? ['**STORAGE'] : []),
  ];
  return options.length === 0 ? '' : `, ${options.join(', ')}`;
}

/** The columns of the levels from the path of each file (include_file_paths), counted from its end. */
function levelColumns(levels: readonly FolderLevel[]): string[] {
  return [
    "parts = pl.col('filename').str.replace_all('\\\\', '/', literal=True).str.split('/')",
    'frame = frame.with_columns(',
    ...levels.map((level, index) => {
      const part = `parts.list.get(-${levels.length - index + 1})`;
      const value = level.key === undefined ? part : `${part}.str.replace('^[^=]*=', '')`;
      return `    ${value}.alias(${pyString(level.column)}),`;
    }),
    ").drop('filename')",
  ];
}

function renameLines(levels: readonly FolderLevel[]): string[] {
  const renamed = levels.filter(({ key, column }) => key !== undefined && key !== column);
  return renamed.length === 0
    ? []
    : [
        `frame = frame.rename({${renamed.map(({ key = '', column }) => `${pyString(key)}: ${pyString(column)}`).join(', ')}})`,
      ];
}

/** A JSON file holds an array (read_json) or one value per line (read_ndjson): the first that reads it. */
const READ_JSON_FUNCTION = [
  'def read_json_file(path):',
  '    """Read a JSON file with an array, or with one value per line."""',
  '    try:',
  '        return pl.read_json(path)',
  '    except pl.exceptions.ComputeError:',
  '        return pl.read_ndjson(path)',
  '',
  '',
];

/** The lines that read the source into the LazyFrame or DataFrame `frame`. */
export function polarsReadLines(source: ImportSource): string[] {
  if ('file' in source) {
    switch (source.kind) {
      case 'csv':
        return [`frame = pl.scan_csv(SOURCE${readerOptions(source, ['glob=False'])})`];
      case 'parquet':
        return [`frame = pl.scan_parquet(SOURCE${readerOptions(source, ['glob=False'])})`];
      case 'xlsx':
        return [
          '# The first sheet; read another with sheet_name=... or all with sheet_id=0.',
          'frame = pl.read_excel(SOURCE)',
        ];
      case 'json':
        return linesJson(source.file)
          ? [`frame = pl.scan_ndjson(SOURCE${readerOptions(source, [])})`]
          : [...READ_JSON_FUNCTION, 'frame = read_json_file(SOURCE)'];
    }
  }
  const levels = source.levels ?? [];
  const hive = levels.length > 0 && source.kind === 'parquet' && hiveOnly(levels);
  const paths = levels.length > 0 && !hive ? ["include_file_paths='filename'"] : [];
  const lines = (() => {
    switch (source.kind) {
      case 'parquet':
        return [
          `frame = pl.scan_parquet(SOURCE${readerOptions(source, [...(hive ? ['hive_partitioning=True'] : paths), "missing_columns='insert'"])})`,
        ];
      case 'csv':
        return [
          `frame = pl.scan_csv(SOURCE${readerOptions(source, [...paths, "missing_columns='insert'"])})`,
        ];
      case 'json':
        return linesJson(source.suffix)
          ? [`frame = pl.scan_ndjson(SOURCE${readerOptions(source, paths)})`]
          : [
              ...READ_JSON_FUNCTION,
              '# read_json reads one file: every file of the pattern, then one frame with the columns of all.',
              'frame = pl.concat(',
              `    [read_json_file(path)${paths.length > 0 ? ".with_columns(pl.lit(path).alias('filename'))" : ''} for path in sorted(glob.glob(SOURCE))],`,
              "    how='diagonal_relaxed',",
              ')',
            ];
      case 'xlsx':
        return ['frame = pl.read_excel(SOURCE)'];
    }
  })();
  return [
    ...(levels.length === 0
      ? []
      : hive
        ? ['# Polars makes the key of each level a column and types its values (hive_partitioning).']
        : ['# The column of each level takes the folder names from the path of the file, as text.']),
    ...lines,
    ...(hive ? renameLines(levels) : levels.length > 0 ? levelColumns(levels) : []),
  ];
}

/** Whether the read lines use the glob module (a folder of JSON files with arrays). */
export const polarsNeedsGlob = (source: ImportSource): boolean =>
  !('file' in source) && source.kind === 'json' && !linesJson(source.suffix);
