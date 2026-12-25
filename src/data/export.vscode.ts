import * as vscode from 'vscode';
import type { SnapshotId } from '../catalog/model';
import { countsFirst, shownPath } from '../export/copy';
import { writingFile } from '../export/file';
import { withLogo } from '../export/logo.vscode';
import { chooseExportTarget, confirmTargetRows, saveTo } from '../export/save.vscode';
import { groupedPlural } from '../shell/numbers';
import type { DataActions } from './commands.vscode';
import { countRelation, exportRelation } from './export';
import type { DataTarget } from './resolve';

/**
 * Export...: the whole table or view at the snapshot that the tree shows, written to a CSV, Parquet, JSON, Markdown,
 * Excel or HTML file that the user chooses, in the read-only engine of the data preview. A Markdown or HTML table of
 * many rows is asked about first; the header of an HTML file names the connection and the snapshot, with the logo of
 * aantje from `extensionUri`. A failed or cancelled export leaves no partial file.
 */
export async function exportToFile(
  actions: Pick<DataActions, 'read'>,
  target: DataTarget,
  snapshot: SnapshotId | undefined,
  extensionUri?: vscode.Uri,
): Promise<void> {
  const { table } = target.relation;
  const name = `${table.schema}.${table.table}`;
  const file = await chooseExportTarget(`Export ${name}`, name);
  if (!file) return;
  if (countsFirst(file)) {
    const rows = await actions.read(target, snapshot, `Counting the rows of ${name}...`, (access, signal) =>
      countRelation(access, table, signal),
    );
    if (!(await confirmTargetRows(file, rows))) return;
  }
  // A DuckDB database without DuckLake has no snapshot to name (#512).
  const origin = await withLogo(extensionUri, {
    connection: target.profile.name,
    ...(target.profile.kind === 'plain'
      ? {}
      : { snapshot: snapshot === undefined ? 'latest' : `@${snapshot}` }),
  });
  const rows = await saveTo(file.save, () =>
    writingFile(file.path, () =>
      actions.read(target, snapshot, `Exporting ${name}...`, (access, signal) =>
        exportRelation(access, table, file, signal, origin),
      ),
    ),
  );
  void vscode.window.showInformationMessage(
    `Exported ${groupedPlural(rows, 'row')} of "${name}" to ${shownPath(file)}.`,
  );
}
