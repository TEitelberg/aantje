import { mkdir, stat } from 'node:fs/promises';
import { dirname } from 'node:path';
import * as vscode from 'vscode';
import type { ActiveConnection } from '../active-connection.vscode';
import { attachNewLake } from '../azure/attach-lake';
import { allowIpCommandFor } from '../azure/blocked-ip';
import type { Register } from '../command.vscode';
import type { ViewTrustStore } from '../data/trust';
import type { DataAccess } from '../data/types';
import { globalValue } from '../catalog/model';
import { userMessageOf } from '../errors';
import { logFailure } from '../log';
import type { Logger } from '../log';
import type { QueryEditors } from '../sql/editor';
import type { QueryHistory } from '../sql/history';
import type { StorageValues } from '../storage/config';
import type { CatalogTree } from '../tree/model';
import type { TreeNode } from '../tree/refs';
import { openForTest, openWithPassword } from './connect';
import type { ConnectDeps } from './connect';
import { certificateFingerprint } from './fingerprint';
import { askEnvironment } from './environment';
import { askFolder, knownFolders } from './folder';
import type { WizardUi } from './ports';
import { createWizardUi } from './ports.vscode';
import type { ConnectionProfile } from './profile';
import { setStorageSignInFlow } from './storage-sign-in';
import type { IcebergCopies } from '../iceberg/records';
import type { ConnectionStore } from './store';
import { successText, testCatalogAndStorage } from './test';
import type { PlainDatabases } from '../plain/registry';
import { addConnectionFlow, editConnectionFlow, removeConnectionFlow } from './wizard';
import type { WizardDeps } from './wizard';

interface ConnectionCommandEnv {
  readonly tree: CatalogTree;
  readonly store: ConnectionStore;
  readonly view: vscode.TreeView<TreeNode>;
  readonly logger: Logger;
  readonly connect: ConnectDeps;
  /** The DuckDB databases of the connections without DuckLake: Add Connection creates the file of a new one in it. */
  readonly plainDatabases: Pick<PlainDatabases, 'borrow' | 'peek'>;
  /** The access the engine uses to test the storage; the typed password and sign-in values are not stored yet. */
  readonly testAccess: (
    profile: ConnectionProfile,
    password: string | undefined,
    storageValues: StorageValues | undefined,
  ) => Promise<DataAccess>;
  /** Sessions that were opened with the old sign-in of the storage are closed. */
  readonly editors: Pick<QueryEditors, 'closeSessionsOf'>;
  /** The sign-in name of the Microsoft account, which the wizard prefills as the user of an Entra login. */
  readonly entraUser: (tenant: string | undefined) => Promise<string>;
  readonly trust: ViewTrustStore;
  /** A removed connection takes its Query History with it. */
  readonly history: Pick<QueryHistory, 'clear'>;
  /** A removed connection takes its records of the copies to Iceberg with it. */
  readonly icebergCopies: Pick<IcebergCopies, 'forget'>;
  readonly active: ActiveConnection;
  /** Ids of the connections that Edit Connection is saving; the change of the setting must not reopen them. */
  readonly editing: Set<string>;
  readonly register: Register;
}

/** Add, edit, remove, test, connect, disconnect and refresh a connection; each failure is logged and shown. */
export function registerConnectionCommands(env: ConnectionCommandEnv): vscode.Disposable[] {
  const { tree, store, view, active, register } = env;
  const ui = createWizardUi();
  // The wizard shows a failure and goes on, so nothing above it logs it; a message that points to the output channel
  // needs an entry there.
  const logged = <T>(what: string, run: () => Promise<T>): Promise<T> => logFailure(env.logger, what, run);
  const wizard = wizardDeps(env, logged);
  const mayDiscard = discardCheck(env, ui);

  return [
    register('aantje.addConnection', async () => {
      await addConnectionFlow(ui, wizard);
    }),

    register('aantje.editConnection', async (node) => {
      const profile = node && store.get(node.ref.connectionId);
      if (!profile) {
        return;
      }
      env.editing.add(profile.id);
      try {
        // A new password does not change the setting, so the open connection has to be refreshed explicitly.
        if (await editConnectionFlow(ui, profile, wizard)) {
          tree.refresh(node);
        }
      } finally {
        env.editing.delete(profile.id);
      }
    }),

    register('aantje.removeConnection', async (node) => {
      const profile = node && store.get(node.ref.connectionId);
      if (profile && (await removeConnectionFlow(ui, profile, wizard))) {
        // A removed connection must not leave its permission to resolve views, or the SQL it ran, behind.
        await env.trust.revoke(profile);
        await env.history.clear(profile.id);
        await env.icebergCopies.forget({ connectionId: profile.id });
      }
    }),

    ...registerMarkings(register, store, ui),

    register('aantje.setStorageSignIn', async (node) => {
      const profile = node && store.get(node.ref.connectionId);
      if (!profile) {
        return;
      }
      await setStorageSignInFlow(ui, profile, {
        store,
        afterStored: async () => {
          await env.editors.closeSessionsOf(profile.id);
          tree.refresh(node);
        },
      });
    }),

    register('aantje.testConnection', async (node) => {
      const profile = node && store.get(node.ref.connectionId);
      if (!profile) {
        return;
      }
      try {
        const tested = await ui.withProgress(`Testing connection "${profile.name}"...`, () =>
          testCatalogAndStorage({
            // A database without DuckLake is tested on its own DuckDB unless it is connected (#512).
            open: () =>
              profile.kind === 'plain'
                ? openForTest(profile, undefined, env.connect)
                : openWithPassword(profile, env.connect),
            // The password was stored when the open had to ask for it, so the stored one is current.
            access: async () => env.testAccess(profile, await store.password(profile), undefined),
            storage: profile.kind !== 'quack',
          }),
        );
        ui.info(successText(profile.name, tested));
      } catch (error) {
        env.logger.error(`Testing the connection "${profile.name}" failed.`, error);
        ui.error(`Connection test failed: ${userMessageOf(error)}`);
      }
    }),

    register('aantje.connect', async (node) => {
      if (!node) {
        return;
      }
      await tree.connect(node.ref.connectionId);
      active.select(node.ref.connectionId);
      const { status, error } = tree.state(node.ref.connectionId);
      if (status === 'error') {
        const message = `Cannot connect to "${node.label}": ${error ?? 'unknown error'}`;
        const profile = store.get(node.ref.connectionId);
        const allowIp = profile && allowIpCommandFor(profile, error ?? '');
        if (allowIp !== undefined) {
          const allow = 'Allow my IP';
          void Promise.resolve(
            vscode.window.showErrorMessage(
              `${message} Your IP address may be blocked by the firewall of the server.`,
              allow,
            ),
          ).then((choice) => (choice === allow ? vscode.commands.executeCommand(allowIp, node) : undefined));
          return;
        }
        void vscode.window.showErrorMessage(message);
        return;
      }
      await view.reveal(node, { expand: true });
    }),

    register('aantje.disconnect', async (node) => {
      if (node && (await mayDiscard(node.ref.connectionId))) {
        await tree.disconnect(node.ref.connectionId);
      }
    }),

    register('aantje.refresh', (node) => {
      tree.refresh(node);
    }),
  ];
}

/** What the wizard asks of the extension: the test, the data path, new files, the certificate, the Microsoft account. */
function wizardDeps(
  env: ConnectionCommandEnv,
  logged: <T>(what: string, run: () => Promise<T>) => Promise<T>,
): WizardDeps {
  const { store } = env;
  return {
    store,
    certificateFingerprint: (host, port) =>
      logged(`Reading the TLS certificate of ${host}:${port}`, () => certificateFingerprint(host, port)),
    entraUser: (tenant) => logged('Signing in with the Microsoft account', () => env.entraUser(tenant)),
    testConnection: (profile, password, storageValues) =>
      logged(`Testing the connection "${profile.name}"`, () =>
        testCatalogAndStorage({
          open: () => openForTest(profile, password, env.connect),
          access: () => env.testAccess(profile, password, storageValues),
          storage: profile.kind !== 'quack',
        }),
      ),
    dataPathOf: async (profile, password) => {
      const { reader } = await openForTest(profile, password, env.connect);
      try {
        return globalValue(await reader.metadata(), 'data_path');
      } finally {
        await reader.close();
      }
    },
    storageSecretsChanged: (profile) => env.editors.closeSessionsOf(profile.id),
    newDatabase: {
      exists: (path) =>
        stat(path).then(
          () => true,
          () => false,
        ),
      create: async (profile) => {
        await mkdir(dirname(profile.path), { recursive: true });
        await logged(`Creating the DuckDB database of the connection "${profile.name}"`, async () => {
          (await env.plainDatabases.borrow(profile, { create: true })).release();
        });
      },
    },
    fileLake: {
      exists: (path) =>
        stat(path).then(
          () => true,
          () => false,
        ),
      create: async (profile, dataPath, storageValues) => {
        // SQLite and DuckDB make the file, not the folder it is in.
        await mkdir(dirname(profile.path), { recursive: true });
        await logged(`Creating a DuckLake for the connection "${profile.name}"`, async () =>
          attachNewLake(await env.testAccess(profile, undefined, storageValues), dataPath, {
            sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
            report: () => undefined,
            log: env.logger,
          }),
        );
      },
    },
  };
}

// A database in memory loses what it holds when it disconnects: with tables or views in it, the user is asked first.
function discardCheck(env: ConnectionCommandEnv, ui: WizardUi): (connectionId: string) => Promise<boolean> {
  const { store, tree } = env;
  return async (connectionId: string): Promise<boolean> => {
    const profile = store.get(connectionId);
    const reader = tree.reader(connectionId);
    if (
      profile?.kind !== 'plain' ||
      profile.path !== undefined ||
      !reader ||
      !env.plainDatabases.peek(connectionId)
    ) {
      return true;
    }
    const held = await reader.entries(0).catch(() => []);
    return (
      held.length === 0 ||
      ui.confirm(
        `Disconnect "${profile.name}"? Its database is in memory: the ${held.length === 1 ? 'table or view' : `${held.length} tables and views`} in it are lost.`,
        'Disconnect',
      )
    );
  };
}

/**
 * The markings of a connection, each written on its own into its entry, as Edit Connection writes it; the tree follows
 * the setting: its environment and its folder in the explorer (#511).
 */
function registerMarkings(register: Register, store: ConnectionStore, ui: WizardUi): vscode.Disposable[] {
  return [
    // The environment of the connection on its own, without the other questions of Edit Connection (#511).
    register('aantje.setConnectionEnvironment', async (node) => {
      const profile = node && store.get(node.ref.connectionId);
      if (!profile) {
        return;
      }
      const answer = await askEnvironment(ui, `Set Environment of "${profile.name}"`, profile.environment);
      if (answer !== undefined) {
        await store.setEnvironment(profile.id, answer.environment);
      }
    }),

    // The folder of the explorer: written into the entry as Edit Connection writes it; the tree follows the setting.
    register('aantje.moveToFolder', async (node) => {
      const profile = node && store.get(node.ref.connectionId);
      if (!profile) {
        return;
      }
      const known = knownFolders(store.list().map(({ folder }) => folder));
      const folder = await askFolder(ui, profile.name, profile.folder, known);
      if (folder !== undefined) {
        await store.moveToFolder(profile.id, folder);
      }
    }),
  ];
}
