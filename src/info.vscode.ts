import * as vscode from 'vscode';
import { loadEngine } from './duckdb/engine';
import { infoLines } from './info';
import { moduleNames } from './optional/about';

const DETAILS: vscode.MessageItem = { title: 'Details' };
const COPY: vscode.MessageItem = { title: 'Copy' };
const OK: vscode.MessageItem = { title: 'OK', isCloseAffordance: true };

/**
 * Info: the versions of aantje and of its DuckDB engine in a dialog. Details opens the page of aantje in the Extensions
 * view (README, features, changelog), Copy puts the lines on the clipboard.
 */
export async function showInfo(
  extension: Pick<vscode.Extension<unknown>, 'id' | 'packageJSON'>,
): Promise<void> {
  const duckdb = await loadEngine().then(
    (engine) => engine.version(),
    () => undefined,
  );
  const lines = infoLines({
    version: (extension.packageJSON as { version: string }).version,
    duckdb,
    platform: `${process.platform}-${process.arch}`,
    modules: moduleNames,
  });
  const choice = await vscode.window.showInformationMessage(
    'aantje',
    { modal: true, detail: lines.join('\n') },
    DETAILS,
    COPY,
    OK,
  );
  if (choice === DETAILS) {
    await vscode.commands.executeCommand('extension.open', extension.id);
  } else if (choice === COPY) {
    await vscode.env.clipboard.writeText(['aantje', ...lines].join('\n'));
  }
}
