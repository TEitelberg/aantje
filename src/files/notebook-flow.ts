import { effectiveStorage } from '../connections/profile';
import type { ConnectionProfile } from '../connections/profile';
import type { S3Settings } from '../data/types';
import { withoutInvisible } from '../markdown';
import type { NotebookCell } from '../notebook/build';
import { buildFileNotebook } from '../notebook/files';
import type { FileNotebookTarget } from '../notebook/files';
import { polarsRefusal } from '../notebook/polars';
import { commitAuthorOf } from '../sql/commit-message';
import type { TreeNode } from '../tree/refs';
import { nameOf, newTable, sourceOf } from './import-flow';
import type { SourceEnv } from './import-flow';
import { proposedTableName } from './scripts';

// Create Notebook on a file or a folder of the Files folder (#561): what to read, as for an import script, then for
// a load the schema and the name of the new table, then a notebook that opens unsaved. Nothing runs.

export type FileNotebookKind = FileNotebookTarget['kind'];

export interface FileNotebookEnv extends SourceEnv {
  profile(connectionId: string): ConnectionProfile | undefined;
  /** The `aantje.s3.*` settings, the extension directory and `aantje.commitAuthor`. */
  settings(): {
    readonly s3: S3Settings;
    readonly extensionDirectory?: string;
    readonly commitAuthor: string;
  };
  open(cells: readonly NotebookCell[]): Promise<void>;
  /** `YYYY-MM-DD`. */
  today(): string;
}

/** The titles of the questions, the names of the entries of the submenu. */
export const FILE_NOTEBOOK_TITLES: Readonly<Record<FileNotebookKind, string>> = {
  explore: 'Explore with DuckDB',
  pandas: 'Load with pandas',
  polars: 'Load with Polars',
  database: 'Load into DuckDB Database',
  lake: 'Load into DuckLake',
};

/** Why the connection takes no such notebook, or nothing. */
function refusal(profile: ConnectionProfile, kind: FileNotebookKind): string | undefined {
  if (kind === 'database') {
    if (profile.kind !== 'plain')
      return 'Load into DuckDB Database loads into a DuckDB database without DuckLake.';
    if (profile.path === undefined) {
      return `The database of "${profile.name}" lives in memory, in this window only: a notebook cannot open it. Import the file with Script as Import into New Table instead.`;
    }
    if (profile.readOnly === true) {
      return `"${profile.name}" opens its database read-only: make it writable with Edit Connection to load into it.`;
    }
  }
  if (kind === 'lake' && profile.kind === 'plain') {
    return 'Load into DuckLake loads into the lake of a DuckLake connection.';
  }
  return undefined;
}

async function targetOf(
  env: FileNotebookEnv,
  node: TreeNode,
  profile: ConnectionProfile,
  kind: FileNotebookKind,
): Promise<FileNotebookTarget | undefined> {
  if (kind === 'explore' || kind === 'pandas' || kind === 'polars') return { kind };
  const { connectionId } = node.ref;
  const reader = env.tree.reader(connectionId);
  const snapshot = env.tree.state(connectionId).latestSnapshot;
  if (reader === undefined || snapshot === undefined) {
    env.ui.info('Connect first to choose the schema of the new table.');
    return undefined;
  }
  const name = nameOf(node.ref);
  const table = await newTable(env, reader, snapshot, proposedTableName(name), FILE_NOTEBOOK_TITLES[kind]);
  if (table === undefined) return undefined;
  if (kind === 'database') {
    return profile.kind === 'plain' && profile.path !== undefined
      ? { kind, path: profile.path, table }
      : undefined;
  }
  if (profile.kind === 'plain') return undefined;
  const message = withoutInvisible(`Load ${name} into ${table.schema}.${table.table}`);
  return {
    kind,
    profile,
    table,
    commit: { author: commitAuthorOf(env.settings().commitAuthor, profile), message },
  };
}

/** Asks what to read and, for a load, where it goes, then opens the notebook; returns whether one was opened. */
export async function fileNotebookFlow(
  env: FileNotebookEnv,
  node: TreeNode,
  kind: FileNotebookKind,
): Promise<boolean> {
  const { connectionId } = node.ref;
  const profile = env.profile(connectionId);
  if (profile === undefined) return false;
  const refused = refusal(profile, kind);
  if (refused !== undefined) {
    env.ui.info(refused);
    return false;
  }
  const source = await sourceOf(env, node, FILE_NOTEBOOK_TITLES[kind]);
  if (source === undefined) return false;
  const unreadable = kind === 'polars' ? polarsRefusal(source) : undefined;
  if (unreadable !== undefined) {
    env.ui.info(unreadable);
    return false;
  }
  const target = await targetOf(env, node, profile, kind);
  if (target === undefined) return false;
  const { s3, extensionDirectory } = env.settings();
  const storage = effectiveStorage(profile);
  await env.open(
    buildFileNotebook({
      connectionName: profile.name,
      connectionId,
      target,
      source,
      name: nameOf(node.ref),
      s3,
      ...(storage === undefined ? {} : { storage }),
      ...(extensionDirectory === undefined ? {} : { extensionDirectory }),
      generatedOn: env.today(),
    }),
  );
  return true;
}
