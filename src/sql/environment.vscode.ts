import * as vscode from 'vscode';
import {
  COLOR_ITEMS,
  documentDecoration,
  isEnvironmentColor,
  OFFERED_LABELS,
  validateEnvironmentLabel,
} from '../connections/environment';
import type { ConnectionEnvironment } from '../connections/environment';
import type { ConnectionStore } from '../connections/store';
import { effectiveEnvironment } from './document-environment';
import type { DocumentEnvironment, DocumentEnvironments } from './document-environment';
import type { QueryEditors } from './editor';

/**
 * The environment of a SQL document on its tab (#511): its colour on the title and the first letters of its label as the
 * badge, through a file decoration of the URI of the document, untitled documents included. The document's own
 * environment wins (`DocumentEnvironments`), else that of its connection. The decoration follows the binding of the
 * document, its own environment and the setting `aantje.connections`.
 */
export function decorateDocuments(
  editors: Pick<QueryEditors, 'connectionOf' | 'onDidChange'>,
  store: Pick<ConnectionStore, 'get'>,
  documents: DocumentEnvironments,
): vscode.Disposable {
  const changed = new vscode.EventEmitter<vscode.Uri | undefined>();
  const provider = vscode.window.registerFileDecorationProvider({
    onDidChangeFileDecorations: changed.event,
    provideFileDecoration(uri) {
      const key = uri.toString();
      const own = documents.of(key);
      // Most URIs that VS Code asks about (the files of the explorer) have neither an environment nor a connection.
      const id = editors.connectionOf(key);
      const profile = id === undefined ? undefined : store.get(id);
      const decoration = documentDecoration(
        effectiveEnvironment(own, profile?.environment),
        profile?.name ?? 'This document',
      );
      if (!decoration) return undefined;
      return new vscode.FileDecoration(
        decoration.badge,
        own ? `${own.label} (set for this document)` : decoration.tooltip,
        decoration.color === undefined ? undefined : new vscode.ThemeColor(decoration.color),
      );
    },
  });
  return vscode.Disposable.from(
    changed,
    provider,
    editors.onDidChange(({ key, association }) => {
      if (association) changed.fire(vscode.Uri.parse(key));
    }),
    documents.onDidChange((key) => changed.fire(vscode.Uri.parse(key))),
    vscode.workspace.onDidChangeConfiguration((event) => {
      if (event.affectsConfiguration('aantje.connections')) changed.fire(undefined);
    }),
  );
}

// The answer that hands the document back to its connection, and the one that asks for a label of the user's own;
// no label can be either (no control characters).
const FOLLOW = '\u0001';
const OTHER = '\u0000';

type Item = vscode.QuickPickItem & { readonly value: string };

/** The items of the label question: the connection's, none, the offered labels, the current one, a name of your own. */
function labelItems(
  own: DocumentEnvironment | undefined,
  connection: { readonly name: string; readonly environment?: ConnectionEnvironment } | undefined,
): Item[] {
  const current = own === undefined ? FOLLOW : own === null ? '' : own.label;
  const custom = own && !OFFERED_LABELS.includes(own.label) ? [own.label] : [];
  const items: Item[] = [
    ...(connection
      ? [
          {
            label: 'From the connection',
            description: `${connection.name}: ${connection.environment?.label ?? 'none'}`,
            value: FOLLOW,
          },
        ]
      : []),
    { label: 'None', description: 'No environment for this document', value: '' },
    ...[...OFFERED_LABELS, ...custom].map((label) => ({ label, value: label })),
    { label: 'Other...', description: 'A name of your own', value: OTHER },
  ];
  // The current choice first, so that Enter keeps it.
  return [
    ...items.filter(({ value }) => value === current),
    ...items.filter(({ value }) => value !== current),
  ];
}

/**
 * Asks for the environment of one document (#511): that of its connection, none, or a label and its colour. Undefined
 * when cancelled; else `{ environment }` with the document's own environment, or undefined in it to follow the
 * connection again.
 */
export async function askDocumentEnvironment(
  title: string,
  own: DocumentEnvironment | undefined,
  connection: { readonly name: string; readonly environment?: ConnectionEnvironment } | undefined,
): Promise<{ readonly environment: DocumentEnvironment | undefined } | undefined> {
  const picked = await vscode.window.showQuickPick(labelItems(own, connection), {
    title,
    placeHolder: 'Environment of this document (only a marking, it changes nothing)',
    ignoreFocusOut: true,
  });
  if (!picked) return undefined;
  if (picked.value === FOLLOW) return { environment: undefined };
  if (picked.value === '') return { environment: null };
  const label =
    picked.value === OTHER
      ? await vscode.window.showInputBox({
          title,
          prompt: 'Name of the environment, for example qa or customer-test',
          value: own?.label ?? '',
          validateInput: validateEnvironmentLabel,
          ignoreFocusOut: true,
        })
      : picked.value;
  if (label === undefined || label.trim() === '') return undefined;
  const colors = COLOR_ITEMS.map((item) => ({ ...item }));
  const color = await vscode.window.showQuickPick(
    [
      ...colors.filter(({ value }) => value === own?.color),
      ...colors.filter(({ value }) => value !== own?.color),
    ],
    { title, placeHolder: 'Colour of the environment, on the tab of this document', ignoreFocusOut: true },
  );
  if (!color) return undefined;
  return {
    environment: { label: label.trim(), ...(isEnvironmentColor(color.value) ? { color: color.value } : {}) },
  };
}
