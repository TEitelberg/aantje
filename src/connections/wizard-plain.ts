import { userMessageOf } from '../errors';
import { locate } from '../storage/location';
import { fileRootsSteps } from './file-roots';
import type { PickItem, WizardUi } from './ports';
import type { ConnectionProfile, PlainProfile } from './profile';
import { validateDatabasePath } from './profile';
import type { Answers } from './wizard-answers';
import { DISCARD, EDIT_SETTINGS } from './wizard-step';
import type { Step } from './wizard-step';

// The questions of the connection wizard for a DuckDB database without DuckLake (#512), and the turns between it and a
// DuckLake in a DuckDB file that the connection test offers.

/** Creates the file of a new DuckDB database; the wizard offers it for a path that does not exist. */
export interface NewDatabase {
  exists(path: string): Promise<boolean>;
  create(profile: PlainProfile & { readonly path: string }): Promise<void>;
}

const READ_ONLY_ITEMS: readonly PickItem<'no' | 'yes'>[] = [
  {
    label: 'No',
    description: 'Writable: runs any statement; other programs cannot open the file while it is connected',
    value: 'no',
  },
  {
    label: 'Yes',
    description:
      'Read-only: refuses statements that change the database; other programs can read the file too',
    value: 'yes',
  },
];

// A DuckDB file without the tables of a DuckLake is a DuckDB database: the connection can take it as one.
export const AS_PLAIN: PickItem<'plain'> = {
  label: 'Add as a DuckDB database without DuckLake',
  description: 'Open the file as a DuckDB database, with its schemas and tables',
  value: 'plain',
};

const DUCKLAKE_INSIDE: readonly PickItem<'duckdb' | 'keep' | 'edit' | 'cancel'>[] = [
  {
    label: 'Add as a DuckLake',
    description: 'Open the catalog in the file, with its snapshots and data files',
    value: 'duckdb',
  },
  {
    label: 'Keep as a DuckDB database',
    description: 'Show the tables of the file as they are, the metadata tables of the lake among them',
    value: 'keep',
  },
  EDIT_SETTINGS,
  DISCARD,
];

/** For a database that holds the metadata of a DuckLake: take it as a DuckLake, keep it, go back, or cancel. */
export async function askDucklakeInside(ui: WizardUi): Promise<'duckdb' | 'keep' | 'edit' | 'cancel'> {
  return (await ui.pick('The file holds the metadata of a DuckLake catalog', DUCKLAKE_INSIDE)) ?? 'cancel';
}

/** The first folder of the answers that is not on this machine: the storage of a DuckDB database is for it. */
export function remoteRootOf(answers: Answers): string | undefined {
  return answers.fileRoots
    .split(';')
    .map((root) => root.trim())
    .find((root) => root !== '' && locate(root).family !== 'local');
}

/**
 * A file or memory, read-only only with a file, the folders it reads, and the storage (`storage`, asked with the
 * folders as what it holds) only for a folder that is not local.
 */
export function plainSteps(
  name: Step,
  existing: ConnectionProfile | undefined,
  hasStorage: boolean,
  { storage, environment }: { readonly storage: readonly Step[]; readonly environment: readonly Step[] },
): Step[] {
  return [
    name,
    {
      field: 'path',
      prompt:
        'Path of the DuckDB database file. Leave empty for a database in memory: it starts empty and loses what it holds when it disconnects.',
      validate: (value) => (value.trim() === '' ? undefined : validateDatabasePath(value)),
    },
    {
      field: 'readOnly',
      prompt:
        'Open the database read-only? It is then read-only for the explorer, every SQL editor and the MCP server.',
      choices: READ_ONLY_ITEMS,
      skip: (answers) => answers.path.trim() === '',
    },
    ...fileRootsSteps(existing, true),
    ...storage.map((step): Step => ({
      ...step,
      // A storage that the connection has keeps its questions, so that it can be removed.
      skip: (answers) =>
        (remoteRootOf(answers) === undefined && !hasStorage) || (step.skip?.(answers) ?? false),
    })),
    ...environment,
  ];
}

const NEW_DATABASE_ITEMS: readonly PickItem<'create' | 'edit' | 'cancel'>[] = [
  {
    label: 'Create a new DuckDB database',
    description: 'Make the file with an empty database in it',
    value: 'create',
  },
  { label: 'Edit settings', description: 'Go back and change the path', value: 'edit' },
  DISCARD,
];

/**
 * When the file of the database is missing, offers to create it. `ok` also covers "nothing to do" (in memory, file
 * there, or no way to create one); a failure is shown and goes back.
 */
export async function offerNewDatabase(
  ui: WizardUi,
  newDatabase: NewDatabase | undefined,
  profile: PlainProfile,
): Promise<'ok' | 'edit' | 'cancel'> {
  const { path } = profile;
  if (path === undefined || !newDatabase || (await newDatabase.exists(path))) {
    return 'ok';
  }
  if (profile.readOnly) {
    ui.error(`The file "${path}" does not exist, and a read-only connection cannot create it.`);
    return 'edit';
  }
  const choice = await ui.pick(
    `The file "${path}" does not exist. Create a new DuckDB database there?`,
    NEW_DATABASE_ITEMS,
  );
  if (choice !== 'create') {
    return choice ?? 'cancel';
  }
  try {
    await ui.withProgress(`Creating the DuckDB database "${path}"...`, () =>
      newDatabase.create({ ...profile, path }),
    );
  } catch (error) {
    ui.error(`Could not create the DuckDB database: ${userMessageOf(error)}`);
    return 'edit';
  }
  return 'ok';
}
