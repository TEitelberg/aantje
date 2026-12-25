import { stat } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import * as vscode from 'vscode';
import { uniqueName } from '../azure/lake-profile';
import type { Register } from '../command.vscode';
import type { ConnectionProfile } from '../connections/profile';
import type { ConnectionStore } from '../connections/store';
import type { ViewTrustStore } from '../data/trust';
import type { Logger } from '../log';
import type { PlainDatabases } from '../plain/registry';
import type { CatalogTree } from '../tree/model';
import {
  buildDemo,
  buildLakeDemo,
  demoPaths,
  demoQueries,
  LAKE_DEMO_QUERIES,
  lakeDemoCatalog,
} from './build';

interface DemoEnv {
  /** The global storage of the extension; the demos lie in its folders `demo` and `demo-lake`. */
  readonly storageFolder: string;
  readonly store: Pick<ConnectionStore, 'list' | 'add' | 'newId'>;
  readonly tree: Pick<CatalogTree, 'roots' | 'disconnect'>;
  readonly plainDatabases: Pick<PlainDatabases, 'close'>;
  /** Closes the SQL sessions of a connection: each holds a lake in a DuckDB file open. */
  readonly closeSessions: (connectionId: string) => Promise<void>;
  /** The views of a lake bind only on a connection that the user trusts; aantje wrote those of the demo lake. */
  readonly trust: Pick<ViewTrustStore, 'trust'>;
  readonly openSql: (connectionId: string, text: string) => Promise<void>;
  readonly extensionDirectory: () => string | undefined;
  readonly logger: Logger;
  readonly register: Register;
}

/** One demo: the file its connection opens, how it is built and let go of, its connection and its document. */
interface Demo {
  readonly name: string;
  /** The demo database or the demo lake, in the messages. */
  readonly what: string;
  readonly kind: 'plain' | 'duckdb';
  readonly file: string;
  /** What Reset does, in its question. */
  readonly reset: string;
  readonly build: () => Promise<void>;
  /** Lets go of the file before a build: the engine opens a file once. */
  readonly release: (connectionId: string) => Promise<void>;
  readonly profile: (id: string, name: string) => ConnectionProfile;
  readonly queries: string;
}

/**
 * Add DuckDB Demo Connection (#512): the Oog Shop, a DuckDB database without DuckLake with a folder of files. Add DuckLake
 * Demo Connection (#547): the Oog Shop as a DuckLake whose catalog is a DuckDB file, with a history of snapshots.
 */
export function registerDemoCommands(env: DemoEnv): vscode.Disposable[] {
  return [
    env.register('aantje.addDemoConnection', () => addDemo(env, databaseDemo(env))),
    env.register('aantje.addDuckLakeDemoConnection', () => addDemo(env, lakeDemo(env))),
  ];
}

function databaseDemo(env: DemoEnv): Demo {
  const paths = demoPaths(join(env.storageFolder, 'demo'));
  return {
    name: 'Oog Shop (demo)',
    what: 'demo database',
    kind: 'plain',
    file: paths.database,
    reset: 'Reset builds its database and its files again; what you changed in them is lost.',
    build: async () => {
      await buildDemo(paths.folder, env.extensionDirectory());
      env.logger.info(`Built the demo database ${paths.database} and its files in ${paths.files}.`);
    },
    release: async (connectionId) => {
      await env.tree.disconnect(connectionId);
      await env.plainDatabases.close(connectionId);
    },
    profile: (id, name) => ({
      id,
      name,
      kind: 'plain',
      path: paths.database,
      fileRoots: [paths.files],
      environment: { label: 'demo' },
    }),
    queries: demoQueries(paths),
  };
}

// The demo lake is read-only, so that the explorer and the SQL documents read it at the same time: a session that writes
// to a lake in a DuckDB file holds it alone. Toggle Read-only Session lets a document write.
function lakeDemo(env: DemoEnv): Demo {
  const folder = join(env.storageFolder, 'demo-lake');
  const catalog = lakeDemoCatalog(folder);
  return {
    name: 'Oog Shop Lake (demo)',
    what: 'demo lake',
    kind: 'duckdb',
    file: catalog,
    reset: 'Reset builds the lake and its history again; what you changed in it is lost.',
    build: async () => {
      await buildLakeDemo(folder, env.extensionDirectory());
      env.logger.info(`Built the demo lake ${catalog} and its data files next to it.`);
    },
    release: async (connectionId) => {
      await env.tree.disconnect(connectionId);
      await env.closeSessions(connectionId);
    },
    profile: (id, name) => ({
      id,
      name,
      kind: 'duckdb',
      path: catalog,
      readOnly: true,
      environment: { label: 'demo' },
    }),
    queries: LAKE_DEMO_QUERIES,
  };
}

async function addDemo(env: DemoEnv, demo: Demo): Promise<void> {
  const existing = env.store.list().find((profile) => holdsDemo(profile, demo));
  if (existing && (await exists(demo.file))) {
    const open = 'Open';
    const reset = 'Reset';
    const choice = await vscode.window.showInformationMessage(
      `The demo connection "${existing.name}" is there already.`,
      { modal: true, detail: demo.reset },
      open,
      reset,
    );
    if (choice === undefined) return;
    if (choice === reset) await build(demo, existing.id);
    await show(env, existing.id, demo.queries);
    return;
  }
  await build(demo, existing?.id);
  const id = existing?.id ?? (await add(env, demo));
  await show(env, id, demo.queries);
}

function holdsDemo(profile: ConnectionProfile, demo: Demo): boolean {
  if (profile.kind !== demo.kind || (profile.kind !== 'plain' && profile.kind !== 'duckdb')) return false;
  if (profile.path === undefined) return false;
  const fold = (path: string) => (process.platform === 'win32' ? resolve(path).toLowerCase() : resolve(path));
  return fold(profile.path) === fold(demo.file);
}

async function exists(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch {
    return false;
  }
}

// The engine opens a file once per process: the explorer, the SQL editors and the data features give it back first.
async function build(demo: Demo, connectionId: string | undefined): Promise<void> {
  if (connectionId !== undefined) await demo.release(connectionId);
  await vscode.window.withProgress(
    { location: vscode.ProgressLocation.Notification, title: `Building the ${demo.what}` },
    demo.build,
  );
}

async function add(env: DemoEnv, demo: Demo): Promise<string> {
  const name = uniqueName(demo.name, env.store.list());
  const profile = demo.profile(env.store.newId(name), name);
  await env.store.add(profile);
  if (profile.kind === 'duckdb') await env.trust.trust(profile);
  env.logger.info(`Saved the demo connection "${name}".`);
  return profile.id;
}

// Connect reveals the connection in the explorer; the document of queries is bound to it.
async function show(env: DemoEnv, connectionId: string, queries: string): Promise<void> {
  const node = env.tree
    .roots()
    .find((root) => root.ref.kind === 'connection' && root.ref.connectionId === connectionId);
  if (node) await vscode.commands.executeCommand('aantje.connect', node);
  await env.openSql(connectionId, queries);
}
