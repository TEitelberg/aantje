import { rm } from 'node:fs/promises';
import { basename, dirname, extname, resolve } from 'node:path';
import * as vscode from 'vscode';
import { uniqueName } from '../azure/lake-profile';
import type { Register } from '../command.vscode';
import type { PlainProfile } from '../connections/profile';
import type { ConnectionStore } from '../connections/store';
import { AantjeError } from '../errors';
import type { Logger } from '../log';
import { saveDatabaseCopy } from './copy';
import type { PlainDatabases } from './registry';

interface PlainCommandEnv {
  readonly store: Pick<ConnectionStore, 'get' | 'list' | 'add' | 'newId'>;
  readonly plainDatabases: Pick<PlainDatabases, 'peek'>;
  readonly logger: Logger;
  readonly register: Register;
}

/** The commands of a DuckDB database without DuckLake (#512): Save Database As. */
export function registerPlainCommands(env: PlainCommandEnv): vscode.Disposable[] {
  return [
    env.register('aantje.saveDatabaseAs', async (node) => {
      const profile = node && env.store.get(node.ref.connectionId);
      if (profile?.kind === 'plain') await saveDatabaseAs(env, profile);
    }),
  ];
}

const fold = (path: string): string =>
  process.platform === 'win32' ? resolve(path).toLowerCase() : resolve(path);

/**
 * Copies the open database into a new file, a database in memory above all, which is lost when it disconnects; then
 * offers to add the file as a connection of its own.
 */
async function saveDatabaseAs(env: PlainCommandEnv, profile: PlainProfile): Promise<void> {
  const database = env.plainDatabases.peek(profile.id);
  if (!database) {
    void vscode.window.showInformationMessage(
      `Connect "${profile.name}" first: only an open database can be saved.`,
    );
    return;
  }
  const target = await vscode.window.showSaveDialog({
    title: `Save "${profile.name}" as a DuckDB Database File`,
    filters: { 'DuckDB database': ['duckdb', 'db'] },
    saveLabel: 'Save Database',
    ...(profile.path === undefined ? {} : { defaultUri: vscode.Uri.file(dirname(profile.path)) }),
  });
  if (!target) return;
  const path = target.fsPath;
  // The engine opens a file once per process: a file that a connection has open cannot be replaced.
  const holder = env.store
    .list()
    .find((other) => other.kind === 'plain' && other.path !== undefined && fold(other.path) === fold(path));
  if (holder && env.plainDatabases.peek(holder.id)) {
    throw new AantjeError(
      'LOCKED',
      `"${path}" is open in the connection "${holder.name}". Disconnect it there, or choose another file.`,
    );
  }
  // The dialog asked before it chose an existing file; DuckDB would attach the old database and fill it.
  await rm(path, { force: true });
  await rm(`${path}.wal`, { force: true });
  await vscode.window.withProgress(
    { location: vscode.ProgressLocation.Notification, title: `Saving "${profile.name}"` },
    () => saveDatabaseCopy(database, path),
  );
  env.logger.info(`Saved the database of "${profile.name}" to ${path}.`);
  const add = 'Add as Connection';
  const choice = await vscode.window.showInformationMessage(`Saved "${profile.name}" to ${path}.`, add);
  if (choice !== add) return;
  const name = uniqueName(basename(path, extname(path)), env.store.list());
  // Local folders come along; folders on a storage need their sign-in, which Edit Connection asks for.
  const folders = profile.storage === undefined && profile.fileRoots ? { fileRoots: profile.fileRoots } : {};
  await env.store.add({ id: env.store.newId(name), name, kind: 'plain', path, ...folders });
}
