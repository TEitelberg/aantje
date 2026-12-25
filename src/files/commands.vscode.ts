import * as vscode from 'vscode';
import type { Register } from '../command.vscode';
import type { ConnectionProfile } from '../connections/profile';
import { readDataSettings } from '../data/access.vscode';
import { pickerLabel } from '../messages';
import { openNotebook } from '../notebook/open.vscode';
import { pickOne } from '../pick.vscode';
import type { CatalogTree } from '../tree/model';
import type { TreeNode } from '../tree/refs';
import { importFlow } from './import-flow';
import type { ImportUi } from './import-flow';
import { fileNotebookFlow } from './notebook-flow';
import type { FileNotebookEnv, FileNotebookKind } from './notebook-flow';

interface FilesCommandEnv {
  readonly tree: CatalogTree;
  readonly register: Register;
  /** Opens the text in a new SQL editor bound to the connection; it never runs it. */
  readonly openSql: (connectionId: string, text: string) => Promise<void>;
  /** The profile of a connection, for Create Notebook. */
  readonly profile: (connectionId: string) => ConnectionProfile | undefined;
}

// The entries of the submenu Create Notebook of a file or a folder (#561).
const NOTEBOOK_COMMANDS: Readonly<Record<FileNotebookKind, string>> = {
  explore: 'aantje.fileNotebookExplore',
  pandas: 'aantje.fileNotebookPandas',
  polars: 'aantje.fileNotebookPolars',
  database: 'aantje.fileNotebookDatabase',
  lake: 'aantje.fileNotebookLake',
};

const ui: ImportUi = {
  async pick(title, placeholder, items, active) {
    const rows = items.map((item) => ({
      label: item.label,
      description: item.description,
      value: item.value,
    }));
    const chosen = await pickOne(rows, {
      title,
      placeholder,
      active: rows.filter((row) => active !== undefined && row.value === active),
    });
    return chosen?.value;
  },
  input: (title, prompt, value, validate) =>
    Promise.resolve(
      vscode.window.showInputBox({
        title,
        prompt,
        value,
        ignoreFocusOut: true,
        validateInput: (text) => (text.trim() === '' ? 'Enter a name.' : validate?.(text)),
      }),
    ),
  info: (message) => void vscode.window.showInformationMessage(message),
};

/** The path of a file or folder node of the Files folder; undefined for any other node. */
function pathOf(node: TreeNode | undefined): string | undefined {
  const ref = node?.ref;
  return ref?.kind === 'file' ? ref.entry.path : ref?.kind === 'fileFolder' ? ref.place.path : undefined;
}

/** Copy Path, Refresh, the two import scripts and the notebooks of the folder Files. */
export function registerFilesCommands({
  tree,
  register,
  openSql,
  profile,
}: FilesCommandEnv): vscode.Disposable[] {
  const notebookEnv: FileNotebookEnv = {
    tree,
    ui,
    profile,
    settings: () => {
      const { s3, extensionDirectory } = readDataSettings();
      const commitAuthor = vscode.workspace.getConfiguration('aantje').get<string>('commitAuthor') ?? '';
      return { s3, ...(extensionDirectory === undefined ? {} : { extensionDirectory }), commitAuthor };
    },
    open: openNotebook,
    today: () => new Date().toISOString().slice(0, 10),
  };
  return [
    ...Object.entries(NOTEBOOK_COMMANDS).map(([kind, command]) =>
      register(command, async (node) => {
        if (node) await fileNotebookFlow(notebookEnv, node, kind as FileNotebookKind);
      }),
    ),
    register('aantje.copyPath', async (node) => {
      const path = pathOf(node);
      if (path === undefined) return;
      await vscode.env.clipboard.writeText(path);
      vscode.window.setStatusBarMessage(`Copied ${pickerLabel(path)}`, 3000);
    }),
    register('aantje.refreshFiles', (node) => {
      if (node) tree.refreshFiles(node);
    }),
    register('aantje.scriptImportFile', async (node) => {
      if (node) await importFlow({ tree, ui, openSql }, node, 'create');
    }),
    register('aantje.scriptInsertFile', async (node) => {
      if (node) await importFlow({ tree, ui, openSql }, node, 'insert');
    }),
  ];
}
