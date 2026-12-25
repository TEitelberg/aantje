import { storedValueNames } from '../storage/config';
import type { AzureStorage, OneLakeStorage, StorageConfig, StoredValueName } from '../storage/config';
import { storageExtensions, storageSecretTemplate } from '../storage/statements';
import type { SecretTemplateField } from '../storage/statements';
import { pyString } from './python';

// The storage of a connection in a notebook (build.ts, files.ts).
//
// The notebook creates the same secret as the engine. `storageSecretTemplate` (src/storage/statements.ts) returns the
// statement of the engine as fields with the secret values left out; `secretSqlLines` turns them into a Python function
// that puts the values of variables back in, so the statement text comes from the one set of builders and
// notebook-run.test.ts can compare it with `setupStatements`. The values come from environment variables or a prompt
// in the configuration cell, or from the device code sign-in cell; they never appear in a cell. Only the name of the
// secret differs from the engine's: one per connection.

export const VALUE_VARIABLES: Readonly<Record<StoredValueName | 'accessToken', string>> = {
  keyId: 'STORAGE_KEY_ID',
  secretKey: 'STORAGE_SECRET_KEY',
  sessionToken: 'STORAGE_SESSION_TOKEN',
  connectionString: 'STORAGE_CONNECTION_STRING',
  accountKey: 'STORAGE_ACCOUNT_KEY',
  sasToken: 'STORAGE_SAS_TOKEN',
  clientSecret: 'STORAGE_CLIENT_SECRET',
  accessToken: 'STORAGE_ACCESS_TOKEN',
};

const VALUE_ENVIRONMENT: Readonly<Record<StoredValueName, string>> = {
  keyId: 'AWS_ACCESS_KEY_ID',
  secretKey: 'AWS_SECRET_ACCESS_KEY',
  sessionToken: 'AWS_SESSION_TOKEN',
  connectionString: 'AZURE_STORAGE_CONNECTION_STRING',
  accountKey: 'AZURE_STORAGE_ACCOUNT_KEY',
  sasToken: 'AZURE_STORAGE_SAS_TOKEN',
  clientSecret: 'AZURE_CLIENT_SECRET',
};

// A session token is optional: no prompt, and the secret leaves the field out when it is empty.
const VALUE_PROMPTS: Readonly<Partial<Record<StoredValueName, string>>> = {
  keyId: 'Storage access key id: ',
  secretKey: 'Storage secret access key: ',
  connectionString: 'Azure storage connection string: ',
  accountKey: 'Azure storage account key: ',
  sasToken: 'Azure storage SAS token: ',
  clientSecret: 'Azure client secret: ',
};

export const STORAGE_SCOPE = 'https://storage.azure.com/.default';

/** The secret of a notebook: one name per connection, a plain identifier whatever the id of the profile is. */
export function notebookSecretName(profileId: string): string {
  const id = profileId
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 40);
  return id === '' ? 'aantje_storage' : `aantje_storage_${id}`;
}

/** Whether the storage is read with the Microsoft sign-in of the user: the kernel asks for a device code then. */
export const entraStorage = (storage: StorageConfig | undefined): storage is AzureStorage | OneLakeStorage =>
  (storage?.kind === 'azure' || storage?.kind === 'onelake') && storage.signIn === 'entra';

/** A Python string literal of the value, or `None` for an empty one. */
export function optionalString(value: string | undefined): string {
  const trimmed = value?.trim() ?? '';
  return trimmed === '' ? 'None' : pyString(trimmed);
}

/** The variables that hold secret values of the storage; the connection cell deletes them. */
export function storageVariableNames(storage: StorageConfig): string[] {
  return [
    ...storedValueNames(storage).map((name) => VALUE_VARIABLES[name]),
    ...(entraStorage(storage) ? [VALUE_VARIABLES.accessToken] : []),
  ];
}

/** The lines of the configuration cell that read the secret values of the storage. */
export function storageVariables(storage: StorageConfig): string[] {
  const lines = storedValueNames(storage).flatMap((name) => {
    const variable = VALUE_VARIABLES[name];
    const environment = `os.environ.get(${pyString(VALUE_ENVIRONMENT[name])})`;
    const prompt = VALUE_PROMPTS[name];
    const read =
      prompt === undefined ? environment : `${environment} or getpass.getpass(${pyString(prompt)})`;
    return [
      `${variable} = ${read}`,
      ...(name === 'sasToken' ? [`${variable} = ${variable}.removeprefix('?')`] : []),
      // Both values go into a connection string whose parts a `;` would separate.
      ...(name === 'accountKey' || name === 'sasToken'
        ? [
            `if ';' in ${variable}:`,
            "    raise ValueError('A semicolon would split the connection string of the storage account.')",
          ]
        : []),
    ];
  });
  return [
    `# Storage (${storage.kind}): the secret values come from environment variables, else they are asked for here.`,
    ...(lines.length === 0 ? ['# This sign-in needs no secret value here.'] : lines),
  ];
}

/** The extension statements of the storage: all of them, those of every system, and those of Linux only. */
export function storageExtensionStatements(storage: StorageConfig): {
  all: string[];
  common: string[];
  linux: string[];
} {
  const resolved = { config: storage, values: {} };
  const common = storageExtensions(resolved, 'win32');
  const all = storageExtensions(resolved, 'linux');
  return { all, common, linux: all.filter((statement) => !common.includes(statement)) };
}

/** The lines of the connection cell that load the storage extensions and create the secret. */
export function storageSetupLines(storage: StorageConfig, secretName: string): string[] {
  const { common, linux } = storageExtensionStatements(storage);
  const hasSecret = storageSecretTemplate(storage, secretName) !== undefined;
  return [
    ...(linux.length === 0 ? [] : ['import sys', '']),
    ...common.map((statement) => `con.execute(${pyString(statement)})`),
    ...(linux.length === 0
      ? []
      : [
          "if sys.platform.startswith('linux'):",
          ...linux.map((statement) => `    con.execute(${pyString(statement)})`),
        ]),
    ...(entraStorage(storage) || !hasSecret ? [] : ['', ...secretSqlLines(storage, secretName), '']),
    ...(hasSecret ? ['con.execute(storage_secret_sql())'] : []),
    '',
  ];
}

// The Python function that returns the secret statement; empty when the storage has none.
function secretSqlLines(storage: StorageConfig, secretName: string): string[] {
  const template = storageSecretTemplate(storage, secretName);
  if (template === undefined) {
    return [];
  }
  return [
    'def storage_secret_sql():',
    '    fields = []',
    ...template.fields.flatMap((field) => {
      const append = `fields.append(${fieldExpression(field)})`;
      const [first] = field.values;
      return field.optional && first !== undefined
        ? [`    if ${VALUE_VARIABLES[first]}:`, `        ${append}`]
        : [`    ${append}`];
    }),
    `    return ${pyString(`CREATE OR REPLACE SECRET ${template.name} (`)} + ', '.join(fields) + ')'`,
  ];
}

// A value between two quotes is the whole SQL literal; inside a longer literal only its escaped text is put in.
function fieldExpression({ parts, values }: SecretTemplateField): string {
  const terms: string[] = [];
  let pending = parts[0] ?? '';
  values.forEach((value, index) => {
    const next = parts[index + 1] ?? '';
    const variable = VALUE_VARIABLES[value];
    if (pending.endsWith("'") && next.startsWith("'")) {
      terms.push(...(pending.length > 1 ? [pyString(pending.slice(0, -1))] : []), `lit(${variable})`);
      pending = next.slice(1);
    } else {
      terms.push(...(pending === '' ? [] : [pyString(pending)]), `lit(${variable})[1:-1]`);
      pending = next;
    }
  });
  if (pending !== '') {
    terms.push(pyString(pending));
  }
  return terms.join(' + ');
}

/**
 * The lines of the sign-in cell for a storage read with the Entra token of `credential`: the token, the function that
 * returns the secret statement, and `refresh_storage_secret()`, which replaces it.
 */
export function storageSignInLines(storage: StorageConfig, secretName: string): string[] {
  return [
    `STORAGE_ACCESS_TOKEN = credential.get_token(${pyString(STORAGE_SCOPE)}).token`,
    '',
    '',
    ...secretSqlLines(storage, secretName),
    '',
    '',
    'def refresh_storage_secret():',
    '    """Replace the storage secret with a new token; DuckDB does not renew a token during a long session."""',
    '    global STORAGE_ACCESS_TOKEN',
    `    STORAGE_ACCESS_TOKEN = credential.get_token(${pyString(STORAGE_SCOPE)}).token`,
    '    con.execute(storage_secret_sql())',
  ];
}

/** The sentence of the title cell on the secrets of the storage. */
export function storageSecretText(storage: StorageConfig): string {
  if (entraStorage(storage)) {
    return 'The storage is read with your Microsoft sign-in: the sign-in cell shows a device code to enter in the browser, and `refresh_storage_secret()` replaces the token, which is valid for about an hour. ';
  }
  const names = storedValueNames(storage).map((name) => `\`${VALUE_ENVIRONMENT[name]}\``);
  return names.length === 0
    ? 'The storage needs no secret value here: it signs in with the credential chain or the certificate of this machine. '
    : `The storage secrets come from the environment variables ${names.join(', ')}; a missing one is asked for in the configuration cell. `;
}
