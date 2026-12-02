import * as vscode from 'vscode';
import type { Register } from '../command.vscode';
import type { CatalogTree } from './model';
import { snapshotLimitOf } from './nodes';

/** The setting `aantje.explorer.snapshotLimit`: how many of the newest snapshots the Snapshots folder lists. */
export const readSnapshotLimit = (): number =>
  snapshotLimitOf(vscode.workspace.getConfiguration('aantje').get<unknown>('explorer.snapshotLimit'));

/** Show All Snapshots on the Snapshots folder; a change of the setting reads the folders again. */
export function registerSnapshotFolderCommands(env: {
  readonly tree: CatalogTree;
  readonly register: Register;
}): vscode.Disposable[] {
  const { tree, register } = env;
  return [
    register('aantje.showAllSnapshots', (node) => {
      if (node) tree.showAllSnapshots(node.ref.connectionId);
    }),
    vscode.workspace.onDidChangeConfiguration((event) => {
      if (event.affectsConfiguration('aantje.explorer.snapshotLimit')) tree.reread();
    }),
  ];
}
