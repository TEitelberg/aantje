import { basename } from 'node:path';
import * as vscode from 'vscode';
import { readDataSettings } from '../data/access.vscode';
import type { GridColumn, GridValue } from '../data/types';
import type { FileRowsFormat } from '../grid/protocol';
import { withCancel } from '../progress.vscode';
import { tooManyRows, XLSX_MAX_ROWS } from './excel';
import { replacingFile, writingFile } from './file';
import { exportPage } from './html';
import { withLogo } from './logo.vscode';
import { rowsHtml, writeRowsXlsx } from './grid-rows';
import { askSaveTarget, confirmLongTable, saveTo } from './save.vscode';

/** Where the rows of a grid come from, for the header of an HTML file: the connection and the snapshot, as known. */
export interface RowsOrigin {
  readonly connection?: string;
  /** E.g. `@12`, `latest` or `@16 → @18`. */
  readonly snapshot?: string;
}

/** The rows shown of a grid, which Export as File writes as Excel or HTML (#504). */
export interface RowsExport {
  readonly format: FileRowsFormat;
  readonly columns: readonly GridColumn[];
  /** The rows shown, in the order shown. */
  readonly rows: readonly (readonly GridValue[])[];
  /** The name that the save dialog proposes and the title of an HTML page: `schema.table`, a file or `result-<n>`. */
  readonly stem: string;
  readonly origin: RowsOrigin;
}

const SAVE: Readonly<Record<FileRowsFormat, readonly [string, string]>> = {
  xlsx: ['Excel', 'xlsx'],
  html: ['HTML', 'html'],
};

/**
 * Export as File as Excel or HTML: more rows than a sheet holds are refused before anything is asked, an HTML table of
 * more than `HTML_ASK_ROWS` rows is asked about; then the save dialog, then the file, under a notification with Cancel.
 * Excel is written by DuckDB (`writeRowsXlsx`); HTML is the page of aantje with the logo from `extensionUri`. A failed or
 * cancelled write leaves no partial file.
 */
export async function exportGridRows(request: RowsExport, extensionUri?: vscode.Uri): Promise<void> {
  const { format, columns, rows, stem } = request;
  if (format === 'xlsx' && rows.length > XLSX_MAX_ROWS) {
    void vscode.window.showWarningMessage(tooManyRows(rows.length));
    return;
  }
  if (format === 'html' && !(await confirmLongTable('html', rows.length))) return;
  const [label, extension] = SAVE[format];
  const target = await askSaveTarget({
    title: 'Export as File',
    stem,
    extension,
    filters: { [label]: [extension] },
  });
  if (target === undefined) return;
  const { path } = target;
  await saveTo(target, () =>
    writingFile(path, () =>
      withCancel(`Writing ${basename(path)}...`, async (signal) => {
        if (format === 'xlsx') {
          const { extensionDirectory } = readDataSettings();
          await writeRowsXlsx(columns, rows, path, extensionDirectory ? { extensionDirectory } : {}, signal);
        } else {
          const page = exportPage(stem, rows.length, await withLogo(extensionUri, request.origin));
          await replacingFile(path, (append) => append(rowsHtml(page, columns, rows)));
        }
      }),
    ),
  );
  void vscode.window.showInformationMessage(`Saved ${target.shown}`);
}
