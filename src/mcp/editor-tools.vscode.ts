// The VS Code side of editor_context and run_in_editor: which SQL editor the user worked in last (the focus may be in the
// chat or the results panel by then), what it shows, and the run that the user confirms in a dialog of VS Code.
import * as vscode from 'vscode';
import { askedByAssistant } from '../assistant/asked';
import type { ResultsRunState } from '../grid/results-model';
import type { QueryEditors } from '../sql/editor';
import { openDocumentFor } from '../sql/editor.vscode';
import { documentKey, documentOfKey, editorOf, isSqlDocument } from '../sql/glue.vscode';
import type { EditorDocument, EditorPort, EditorRunOutcome, EditorRunRequest } from './editor-tools';

const RUN = 'Run';

export interface EditorPortDeps {
  readonly editors: QueryEditors;
  readonly results: { lastRun(key: string): ResultsRunState | undefined };
  /** The kind of the catalog of a connection, or the module of a connection of a module. */
  readonly kindOf: (connectionId: string) => string | undefined;
}

interface Remembered {
  readonly key: string;
  readonly selection: { readonly start: number; readonly end: number };
}

const selectionOf = (editor: vscode.TextEditor): Remembered['selection'] => ({
  start: editor.document.offsetAt(editor.selection.start),
  end: editor.document.offsetAt(editor.selection.end),
});

/** The SQL documents that have a tab: those the user has open, not those VS Code still keeps after a close. */
function openSqlDocuments(): vscode.TextDocument[] {
  const tabs = new Set(
    vscode.window.tabGroups.all
      .flatMap((group) => group.tabs)
      .flatMap(({ input }) => (input instanceof vscode.TabInputText ? [input.uri.toString()] : [])),
  );
  return vscode.workspace.textDocuments.filter(
    (document) => isSqlDocument(document) && tabs.has(documentKey(document)),
  );
}

export function createEditorPort(deps: EditorPortDeps): { port: EditorPort; disposable: vscode.Disposable } {
  const { editors, results, kindOf } = deps;
  let last: Remembered | undefined;
  const remember = (editor: vscode.TextEditor | undefined): void => {
    if (editor && isSqlDocument(editor.document)) {
      last = { key: documentKey(editor.document), selection: selectionOf(editor) };
    }
  };
  remember(vscode.window.activeTextEditor);

  const documentOf = (document: vscode.TextDocument, fallback?: Remembered): EditorDocument => {
    const key = documentKey(document);
    const shown = vscode.window.visibleTextEditors.find((editor) => editor.document === document);
    const state = editors.state(key);
    const lastRun = results.lastRun(key);
    return {
      name: editorOf(document).name,
      text: document.getText(),
      selection: shown
        ? selectionOf(shown)
        : fallback?.key === key
          ? fallback.selection
          : { start: 0, end: 0 },
      ...(state && {
        connection: {
          name: state.connectionName,
          kind: kindOf(state.connectionId) ?? 'unknown',
          mode: state.mode,
          readOnly: state.readOnly,
          running: state.running,
          transaction: state.inTransaction,
        },
      }),
      ...(lastRun && { lastRun }),
    };
  };

  const port: EditorPort = {
    editor(name) {
      const open = openSqlDocuments();
      if (name !== undefined) {
        const named = open.find((document) => editorOf(document).name === name);
        return named && documentOf(named, last);
      }
      const active = vscode.window.activeTextEditor;
      if (active && isSqlDocument(active.document)) return documentOf(active.document);
      const remembered = last && documentOfKey(last.key);
      return remembered && open.includes(remembered) ? documentOf(remembered, last) : undefined;
    },
    editors: () =>
      openSqlDocuments().map((document) => {
        const connection = editors.state(documentKey(document))?.connectionName;
        return { name: editorOf(document).name, ...(connection !== undefined && { connection }) };
      }),
    run: (request) => runInEditor(deps, request),
  };
  return {
    port,
    disposable: vscode.Disposable.from(
      vscode.window.onDidChangeActiveTextEditor(remember),
      vscode.window.onDidChangeTextEditorSelection(({ textEditor }) => remember(textEditor)),
    ),
  };
}

/**
 * Opens the SQL in a new SQL editor of the connection, so that the user sees it behind the question, and runs it there
 * after a yes; a no leaves the editor open for the user.
 */
async function runInEditor(
  { editors, results }: EditorPortDeps,
  request: EditorRunRequest,
): Promise<EditorRunOutcome> {
  const document = await openDocumentFor(editors, request.sql, request.connectionId);
  const editor = editorOf(document);
  const answer = await vscode.window.showWarningMessage(
    askedByAssistant(request.question),
    { modal: true },
    RUN,
  );
  if (answer !== RUN) return { kind: 'declined', editor: editor.name };
  const summary = await editors.run(editor, { text: document.getText(), base: 0, record: true });
  if (!summary) return { kind: 'not-run', editor: editor.name };
  const run = results.lastRun(editor.key);
  return { kind: summary.cancelled ? 'cancelled' : 'ran', editor: editor.name, ...(run && { run }) };
}
