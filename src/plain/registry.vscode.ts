import * as vscode from 'vscode';
import type { PlainProfile } from '../connections/profile';
import type { ConnectionStore } from '../connections/store';
import { readDataSettings } from '../data/access.vscode';
import type { DataAccess } from '../data/types';
import type { Logger } from '../log';
import { openerWith } from './database';
import { PlainDatabases } from './registry';

/**
 * The one DuckDB of each connection to a database without DuckLake (#512). It signs in to the storage of its folders
 * through the access of the connection when it opens, and renews an Entra token of that sign-in while it stays open;
 * Disconnect and a changed entry of `aantje.connections` close it.
 */
export function createPlainDatabases(
  context: vscode.ExtensionContext,
  store: Pick<ConnectionStore, 'list'>,
  access: (profile: PlainProfile) => Promise<DataAccess>,
  logger: Logger,
): PlainDatabases {
  const databases = new PlainDatabases(
    openerWith(access, () => readDataSettings().extensionDirectory, logger),
    logger,
  );
  context.subscriptions.push(
    vscode.workspace.onDidChangeConfiguration((event) => {
      if (event.affectsConfiguration('aantje.connections')) void databases.sync(store.list());
    }),
  );
  return databases;
}
