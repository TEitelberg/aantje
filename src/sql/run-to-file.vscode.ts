import * as vscode from 'vscode';
import { registerGuarded } from '../command.vscode';
import { withLogo } from '../export/logo.vscode';
import { chooseExportTarget, confirmTargetRows, saveTo } from '../export/save.vscode';
import type { Logger } from '../log';
import type { EditorRef, QueryEditors } from './editor';
import type { LanguageService } from './language';
import { menuTarget } from './lens.vscode';
import { fileRunRefusal, runToFile } from './run-to-file';

interface RunToFileEnv {
  readonly editors: QueryEditors;
  readonly service: LanguageService;
  readonly logger: Logger;
  readonly editorOf: (document: vscode.TextDocument) => EditorRef;
  /** The folder of the extension, whose logo of aantje heads an HTML file. */
  readonly extensionUri?: vscode.Uri;
}

/**
 * Run to File...: the statement at the cursor (or the selection, when it is one statement) written to a CSV, Parquet,
 * JSON, Markdown, Excel or HTML file in the session of its editor, without the row limit of the grid (`run-to-file.ts`).
 */
export function registerRunToFile({
  editors,
  service,
  logger,
  editorOf,
  extensionUri,
}: RunToFileEnv): vscode.Disposable {
  return registerGuarded(logger, 'aantje.runToFile', async () => {
    const statement = await menuTarget(service);
    if (!statement) return;
    const refused = fileRunRefusal(statement);
    if (refused) {
      void vscode.window.showWarningMessage(refused);
      return;
    }
    const target = await chooseExportTarget('Run to File', 'result');
    if (!target) return;
    const editor = editorOf(statement.document);
    await saveTo(target.save, () =>
      runToFile(
        editors,
        editor,
        statement,
        target,
        (rows) => confirmTargetRows(target, rows),
        (snapshot) => {
          const connection = editors.state(editor.key)?.connectionName;
          return withLogo(extensionUri, {
            ...(connection === undefined ? {} : { connection }),
            ...(snapshot === undefined ? {} : { snapshot }),
          });
        },
      ),
    );
  });
}
