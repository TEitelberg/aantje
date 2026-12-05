import { homedir } from 'node:os';
import { join } from 'node:path';
import * as vscode from 'vscode';
import { safeFileName } from '../grid/model';
import { count } from '../shell/numbers';
import { extensionOf, formatOfPath } from './copy';
import { savingTo, temporaryPathFor } from './file';
import type { ExportTarget, JsonLayout } from './copy';
import { HTML_ASK_ROWS } from './html';
import { MARKDOWN_ASK_ROWS } from './markdown';
import type { MarkdownNull } from './markdown';

/** What the save dialog proposes and offers. */
export interface SaveRequest {
  readonly title: string;
  /** The proposed name without its extension, e.g. `sales.orders`; catalog text, made safe for a file name here. */
  readonly stem: string;
  /** The extension of the proposed name, e.g. `csv`. */
  readonly extension: string;
  /** The filters of the dialog by label, e.g. `{ CSV: ['csv'] }`. */
  readonly filters: Readonly<Record<string, readonly string[]>>;
}

const info = (message: string): void => void vscode.window.showInformationMessage(message);

/**
 * A file that the user chose in the save dialog: `path` is where aantje and DuckDB write it, the file itself on this
 * machine, or a temporary file that `saveTo` copies to `uri` (a file on the computer of the browser of code-server, which
 * "Show Local" picks, or of another file system of VS Code). `shown` names it in messages.
 */
export interface SaveTarget {
  readonly uri: vscode.Uri;
  readonly path: string;
  readonly shown: string;
  readonly temporary: boolean;
}

/** Asks where to save, as `askSavePath` does; any file that VS Code can write, not only one of this machine. */
export async function askSaveTarget(request: SaveRequest): Promise<SaveTarget | undefined> {
  const uri = await vscode.window.showSaveDialog(saveDialogOptions(request));
  if (!uri) return undefined;
  if (uri.scheme === 'file') return { uri, path: uri.fsPath, shown: uri.fsPath, temporary: false };
  return { uri, path: await temporaryPathFor(uri.path), shown: uri.fsPath, temporary: true };
}

/** Runs `write`, which writes `target.path`, then copies a temporary file to the file that the user chose. */
export function saveTo<T>(target: SaveTarget, write: () => Promise<T>): Promise<T> {
  return savingTo(target, write, () =>
    vscode.workspace.fs.copy(vscode.Uri.file(target.path), target.uri, { overwrite: true }),
  );
}

function saveDialogOptions(request: SaveRequest): vscode.SaveDialogOptions {
  const name = safeFileName(request.stem, request.extension);
  const folder = vscode.workspace.workspaceFolders?.find(({ uri }) => uri.scheme === 'file');
  const defaultUri = folder ? vscode.Uri.joinPath(folder.uri, name) : vscode.Uri.file(join(homedir(), name));
  const filters = Object.fromEntries(
    Object.entries(request.filters).map(([label, list]) => [label, [...list]]),
  );
  return { defaultUri, filters, title: request.title };
}

/**
 * Asks where to save, proposing the name in the first workspace folder, else in the home folder. The local path, or
 * undefined when the user cancelled; a writer that only writes files of this machine uses it.
 */
export async function askSavePath(request: SaveRequest): Promise<string | undefined> {
  const uri = await vscode.window.showSaveDialog(saveDialogOptions(request));
  if (!uri) return undefined;
  if (uri.scheme !== 'file') {
    info('aantje writes local files only. Choose a file on this machine.');
    return undefined;
  }
  return uri.fsPath;
}

/**
 * The file of Run to File and Export: the save dialog with the filters CSV, Parquet, JSON, Markdown, Excel and HTML (the
 * extension decides the format), then for `.json` its layout; `.ndjson` and `.jsonl` are one object per line. A CSV file
 * holds every value as it is. Undefined when the user cancelled a question.
 */
export async function chooseExportTarget(title: string, stem: string): Promise<ChosenExport | undefined> {
  const save = await askSaveTarget({
    title,
    stem,
    extension: 'csv',
    filters: {
      CSV: ['csv'],
      Parquet: ['parquet'],
      JSON: ['json', 'ndjson', 'jsonl'],
      Markdown: ['md'],
      Excel: ['xlsx'],
      HTML: ['html'],
    },
  });
  if (save === undefined) return undefined;
  const { path } = save;
  const file = { path, save, ...(save.temporary ? { shown: save.shown } : {}) };
  const format = formatOfPath(path);
  switch (format) {
    case undefined:
      info(
        'Choose a file name that ends in .csv, .parquet, .json, .ndjson, .md, .xlsx or .html: the extension decides the format.',
      );
      return undefined;
    case 'parquet':
    case 'csv':
    case 'xlsx':
    case 'html':
      return { ...file, format };
    case 'markdown':
      return { ...file, format, nulls: markdownNull() };
    case 'json': {
      const layout = extensionOf(path) === 'json' ? await pickJsonLayout() : 'lines';
      return layout && { ...file, format, layout };
    }
  }
}

/** The file of Run to File and Export, with the place the user chose (`saveTo` writes it there). */
export type ChosenExport = ExportTarget & { readonly save: SaveTarget };

/** The setting `aantje.export.markdownNull`: how a NULL shows in a Markdown table. */
export function markdownNull(): MarkdownNull {
  return vscode.workspace.getConfiguration('aantje').get<string>('export.markdownNull') === 'NULL'
    ? 'null'
    : 'empty';
}

/**
 * Asks before a Markdown table of more than `MARKDOWN_ASK_ROWS` rows is written, since nobody reads one that long, and
 * before an HTML table of more than `HTML_ASK_ROWS`, since a browser lays out every row; true to write it.
 */
export async function confirmLongTable(format: 'markdown' | 'html', rows: number): Promise<boolean> {
  const [limit, write, why] =
    format === 'markdown'
      ? [MARKDOWN_ASK_ROWS, 'Write Markdown', 'A Markdown table that long is hard to read']
      : [
          HTML_ASK_ROWS,
          'Write HTML',
          'A browser lays out every row of an HTML page, so one that long opens slowly',
        ];
  if (rows <= limit) return true;
  const choice = await vscode.window.showWarningMessage(
    `The result has ${count(rows)} rows. ${why}; CSV, Parquet or Excel suit it better. Write the ${format === 'markdown' ? 'Markdown' : 'HTML'} file anyway?`,
    { modal: true },
    write,
  );
  return choice === write;
}

/** `confirmLongTable` for the target of Run to File and Export: true at once for a file that is not a table to read. */
export function confirmTargetRows(target: ExportTarget, rows: number): Promise<boolean> {
  return target.format === 'markdown' || target.format === 'html'
    ? confirmLongTable(target.format, rows)
    : Promise.resolve(true);
}

async function pickJsonLayout(): Promise<JsonLayout | undefined> {
  const items: (vscode.QuickPickItem & { readonly layout: JsonLayout })[] = [
    {
      label: 'One object per line (newline-delimited JSON)',
      detail: 'Streams well and suits large results; most tools read it, DuckDB with read_json.',
      layout: 'lines',
    },
    {
      label: 'One JSON array',
      detail: 'A single document: [ {...}, {...} ]. Suits small results that an app reads at once.',
      layout: 'array',
    },
  ];
  const picked = await vscode.window.showQuickPick(items, {
    title: 'Layout of the JSON file',
    placeHolder: 'How the file holds the rows',
    ignoreFocusOut: true,
  });
  return picked?.layout;
}
