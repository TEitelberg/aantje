import { createHash } from 'node:crypto';
import * as vscode from 'vscode';
import { registerGuarded } from '../command.vscode';
import type { Register } from '../command.vscode';
import type { ConnectionEnvironment } from '../connections/environment';
import type { ConnectionProfile, PlainProfile } from '../connections/profile';
import type { ConnectionStore } from '../connections/store';
import { AantjeError, userMessageOf } from '../errors';
import { isShape, isString } from '../guards';
import type { Logger } from '../log';
import { withCancel } from '../progress.vscode';
import { scriptOf } from '../script-templates';
import { openScript } from '../script.vscode';
import { maxRowsOf } from '../data/settings';
import type { CatalogTree } from '../tree/model';
import { holdsFileExclusively, QueryEditors } from './editor';
import type { ExplorerPort, ModuleConnectionRef, QueryUi, SessionAttachment } from './editor';
import { connectStatusContent, queryMenuItems, queryStatusContent } from './editor-status';
import { effectiveEnvironment } from './document-environment';
import type { DocumentEnvironments } from './document-environment';
import { askDocumentEnvironment, decorateDocuments } from './environment.vscode';
import { activeSqlEditor, documentKey, documentOfKey, editorOf, isSqlDocument } from './glue.vscode';
import { askParameterValues } from './parameters.vscode';
import type { QueryHistory } from './history';
import type { LanguageService } from './language';
import type { ResultsView } from './results';
import { runSettingsOf } from './run-guards';
import { guardUi } from './run-guards.vscode';
import { registerResultTable } from './result-table.vscode';
import type { ReadingStatement } from './result-table.vscode';
import { scriptToRun } from './script';
import { openEditorSession } from './editor-session';
import { openPlainSession } from './plain-session';
import { databaseAttachment, lakeAttachment, plainSourceProblem } from '../plain/attach';
import type { PlainAttachment } from '../plain/attach';
import type { PlainDatabases } from '../plain/registry';
import type { SessionAddOn } from './editor-session';
import type { SessionMode, SqlSession } from './session';
import { optionalConnections } from '../optional/connections';
import { connectionOf } from '../optional/context';
import type { OptionalService } from '../optional/types.vscode';

interface QueryEnv {
  readonly editors: QueryEditors;
  readonly tree: CatalogTree;
  readonly store: ConnectionStore;
  readonly logger: Logger;
  readonly register: Register;
  /** Sets a window context key for `when` clauses. */
  readonly setContext: (key: string, value: boolean) => void;
  /** The environments that documents were given one by one (#511), which win over those of their connections. */
  readonly documents: DocumentEnvironments;
  /** The results of the editors, which can be closed and shown again, and the statement of a result set of a menu. */
  readonly results: {
    isCollapsed(key: string): boolean;
    collapse(key: string, collapsed: boolean): void;
    readingStatement(context: unknown): ReadingStatement | undefined;
  };
}

/**
 * Opens the text in an untitled SQL document bound to the connection, so that F5 runs it there; never runs it. `attach`
 * is a further connection the session of the document attaches read-only.
 */
export async function openForConnection(
  editors: QueryEditors,
  text: string,
  connectionId: string,
  attach?: SessionAttachment,
): Promise<void> {
  await openDocumentFor(editors, text, connectionId, attach);
}

/** Like `openForConnection`, and gives the document, for a command that keeps to it. */
export function openDocumentFor(
  editors: QueryEditors,
  text: string,
  connectionId: string,
  attach?: SessionAttachment,
): Promise<vscode.TextDocument> {
  return openScript(text, (document) => editors.associate(editorOf(document), connectionId, attach));
}

export function createQueryUi(): QueryUi {
  return {
    info: (message) => void vscode.window.showInformationMessage(message),
    async pickConnection(profiles) {
      const picked = await vscode.window.showQuickPick(
        profiles.map((profile) => ({
          label: profile.name,
          description:
            profile.kind === 'module'
              ? profile.module
              : [profile.environment?.label, profile.kind, profile.readOnly ? 'read-only' : undefined]
                  .filter((part) => part !== undefined)
                  .join(' · '),
          id: profile.id,
        })),
        {
          title: 'Select Connection for Query',
          placeHolder: 'Connection to run the SQL on',
          ignoreFocusOut: true,
        },
      );
      return picked?.id;
    },
    withProgress: withCancel,
    askParameters: (parameters, initial) => askParameterValues(parameters, initial, 'Parameters of the run'),
    ...guardUi(),
  };
}

/** Selects a statement's range in its document; the results panel calls it on an error click. */
export function revealStatement(
  editors: QueryEditors,
  key: string,
  offset: number,
  length: number,
  logger: Logger,
): void {
  const range = editors.scriptRange(key, offset, length);
  const document = documentOfKey(key);
  if (!range || !document) return;
  vscode.window
    .showTextDocument(document, {
      viewColumn: vscode.window.visibleTextEditors.find((editor) => editor.document === document)?.viewColumn,
      selection: new vscode.Range(
        document.positionAt(range.offset),
        document.positionAt(range.offset + range.length),
      ),
    })
    .then(undefined, (error: unknown) => {
      logger.error('Showing the statement in its editor failed.', error);
    });
}

/** Shows or closes the results of the active SQL editor; without `shown` they toggle, and collapsed ones come back with the last run. */
const showResults = (results: QueryEnv['results'], shown?: boolean) => (): void => {
  const document = vscode.window.activeTextEditor?.document;
  if (document?.languageId !== 'sql') return;
  const key = documentKey(document);
  results.collapse(key, !(shown ?? results.isCollapsed(key)));
};

type QueryState = NonNullable<ReturnType<QueryEditors['state']>> & {
  readonly environment?: ConnectionEnvironment;
};

/**
 * The status bar item of the active editor: the session of a SQL editor with a connection (a click opens its menu),
 * Connect in a SQL editor without one (a click selects one, #139), nothing in any other editor.
 */
function showStatus(
  item: vscode.StatusBarItem,
  document: vscode.TextDocument | undefined,
  state: QueryState | undefined,
): void {
  if (!state && !(document && isSqlDocument(document))) {
    item.hide();
    return;
  }
  const content = state ? queryStatusContent(state) : connectStatusContent();
  item.text = content.text;
  item.tooltip = content.tooltip;
  item.command = state ? 'aantje.queryMenu' : 'aantje.selectQueryConnection';
  item.show();
}

const isUriArg = isShape({ uri: isString }) as (value: unknown) => value is { uri: string };

/** The document that a command names (a URI, or `{ uri }` from a lens), else the active SQL editor's. */
function documentOfArg(arg: unknown): vscode.TextDocument | undefined {
  const named = arg instanceof vscode.Uri ? arg.toString() : isUriArg(arg) ? arg.uri : undefined;
  return named === undefined ? activeSqlEditor()?.document : documentOfKey(named);
}

/**
 * Open in aantje Query... of the file explorer: opens the SQL file and binds it to the connection that the user picks.
 * Declining the pick leaves the file open without a connection.
 */
async function openFileInQuery(editors: QueryEditors, uri: unknown): Promise<void> {
  if (!(uri instanceof vscode.Uri)) {
    void vscode.window.showInformationMessage(
      'Right-click a .sql file in the Explorer to open it in a query.',
    );
    return;
  }
  const opened = await vscode.workspace.openTextDocument(uri);
  const document =
    opened.languageId === 'sql' ? opened : await vscode.languages.setTextDocumentLanguage(opened, 'sql');
  await vscode.window.showTextDocument(document);
  const id = await editors.pickConnection(true);
  if (id) await editors.associate(editorOf(document), id);
}

/** Registers the SQL editor commands, status bar item and context keys; decisions live in `editor.ts`. */
export function registerQueryEditor(env: QueryEnv): vscode.Disposable[] {
  const { editors, tree, store, logger, register, setContext, results, documents } = env;
  const ui = createQueryUi();

  // Completion needs the explorer's catalog; skip it while a writable session holds the file.
  const connectExplorer = (key: string): void => {
    const state = editors.state(key);
    const profile: ConnectionProfile | undefined = state && store.get(state.connectionId);
    if (state && profile && !holdsFileExclusively(profile, state.mode)) {
      if (tree.state(profile.id).status === 'disconnected') void tree.connect(profile.id);
    }
  };

  const statusItem = vscode.window.createStatusBarItem(
    'aantje.queryStatus',
    vscode.StatusBarAlignment.Right,
    100,
  );
  statusItem.name = 'aantje SQL Session';

  const update = (): void => {
    const document = vscode.window.activeTextEditor?.document;
    const state = document?.languageId === 'sql' ? editors.state(documentKey(document)) : undefined;
    setContext('aantje.queryEditor', state !== undefined);
    setContext('aantje.queryRunning', state?.running === true);
    showStatus(
      statusItem,
      document,
      state &&
        document && {
          ...state,
          environment: effectiveEnvironment(
            documents.of(documentKey(document)),
            store.get(state.connectionId)?.environment,
          ),
        },
    );
  };

  const associate = (document: vscode.TextDocument, connectionId: string): Promise<void> =>
    editors.associate(editorOf(document), connectionId);

  // From the lens of a document or with its URI: that document; from the palette or a menu: the active SQL editor.
  const selectConnection = async (arg?: unknown): Promise<void> => {
    const document = documentOfArg(arg);
    const id = document && (await editors.pickConnection(true));
    if (document && id) await associate(document, id);
  };

  return [
    statusItem,
    vscode.Disposable.from(
      editors.onDidChange(({ key, association }) => {
        if (association) connectExplorer(key);
        update();
      }),
    ),
    decorateDocuments(editors, store, documents),
    documents.onDidChange(update),
    vscode.workspace.onDidRenameFiles(({ files }) => {
      for (const { oldUri, newUri } of files) void documents.moved(oldUri.toString(), newUri.toString());
    }),
    // The item shows the environment of the connection; a change of it reopens nothing that would update the item.
    vscode.workspace.onDidChangeConfiguration((event) => {
      if (event.affectsConfiguration('aantje.connections')) update();
    }),
    vscode.window.onDidChangeActiveTextEditor(update),
    vscode.workspace.onDidOpenTextDocument(update),
    vscode.workspace.onDidCloseTextDocument((document) => {
      documents.closed(documentKey(document));
      editors.documentClosed(documentKey(document)).catch((error: unknown) => {
        logger.error('Closing the SQL session of a closed editor failed.', error);
        void vscode.window.showErrorMessage(userMessageOf(error));
      });
    }),

    register('aantje.newQuery', async (node) => {
      const connectionId = node?.ref.connectionId ?? (await editors.pickConnection());
      if (!connectionId) return;
      // A table or view opens with its SELECT; any other node of the lake opens empty (#84).
      const starts = node?.ref.kind === 'table' || node?.ref.kind === 'view';
      await openForConnection(
        editors,
        (starts ? await scriptOf('select', tree, node.ref) : undefined) ?? '',
        connectionId,
      );
    }),

    register('aantje.selectQueryConnection', selectConnection),
    // The button in the title of a SQL editor without a connection; VS Code hands it the URI of that editor.
    register('aantje.connectToDuckLake', selectConnection),
    registerGuarded(logger, 'aantje.openFileInQuery', (uri) => openFileInQuery(editors, uri)),

    register('aantje.runQuery', async () => {
      const editor = activeSqlEditor();
      if (!editor) return;
      const { document, selection } = editor;
      const script = scriptToRun(document.getText(), {
        start: document.offsetAt(selection.start),
        end: document.offsetAt(selection.end),
      });
      await editors.run(editorOf(document), { ...script, record: true });
    }),

    // aantje.runStatement is in lens.vscode.ts: the lens calls it with a statement.

    register('aantje.setQueryParameters', async () => {
      const document = activeSqlEditor()?.document;
      if (document) await editors.setParameters(editorOf(document));
    }),

    register('aantje.cancelQuery', () => {
      const document = vscode.window.activeTextEditor?.document;
      if (document) editors.cancel(documentKey(document));
    }),

    ...registerResultTable({
      editors,
      readingStatement: (context) => results.readingStatement(context),
      open: (text, connectionId) => openForConnection(editors, text, connectionId),
      logger,
    }),

    register('aantje.toggleResults', showResults(results)),
    register('aantje.hideResults', showResults(results, false)),
    register('aantje.showResults', showResults(results, true)),

    register('aantje.toggleReadOnly', async () => {
      const document = activeSqlEditor()?.document;
      if (!document) return;
      if (!editors.connectionOf(documentKey(document))) {
        ui.info('This editor has no connection yet. Select one first.');
        return;
      }
      await editors.toggleMode(documentKey(document));
      connectExplorer(documentKey(document));
    }),

    register('aantje.queryMenu', async () => {
      const document = activeSqlEditor()?.document;
      const state = document && editors.state(documentKey(document));
      if (!document || !state) {
        await selectConnection();
        return;
      }
      const choice = await vscode.window.showQuickPick(
        queryMenuItems(state).map((item) => ({ ...item })),
        { title: `SQL session of ${state.connectionName}`, ignoreFocusOut: true },
      );
      const key = documentKey(document);
      if (choice?.action === 'select') await selectConnection();
      else if (choice?.action === 'toggle') await vscode.commands.executeCommand('aantje.toggleReadOnly');
      else if (choice?.action === 'cancel') editors.cancel(key);
      else if (choice?.action === 'close') await editors.closeSessionOf(key);
      else if (choice?.action === 'environment')
        await vscode.commands.executeCommand('aantje.setDocumentEnvironment');
    }),

    // The environment of the active SQL document alone (#511), with or without a connection.
    register('aantje.setDocumentEnvironment', async () => {
      const document = activeSqlEditor()?.document;
      if (!document) {
        ui.info('Open a SQL document first.');
        return;
      }
      const key = documentKey(document);
      const id = editors.connectionOf(key);
      const profile = id === undefined ? undefined : store.get(id);
      const answer = await askDocumentEnvironment('Set Environment of Document', documents.of(key), profile);
      if (answer) await documents.set(key, answer.environment);
    }),
  ];
}

/** What add-ons give a session, as a hash: their statements and catalogs; the secrets in them are never kept or shown. */
function addOnsSignature(addOns: readonly SessionAddOn[]): string {
  return createHash('sha256')
    .update(JSON.stringify(addOns.map(({ statements, catalogs }) => [statements, catalogs ?? []])))
    .digest('hex');
}

/**
 * The editors of a window: the profiles and the data access of the connections, the results panel that the window
 * shows now, and the settings of a run as VS Code holds them. `optional` is asked for its add-ons whenever a session opens: what optional
 * modules add to it.
 */
export function createQueryEditors(
  {
    store,
    dataAccess,
    history,
    optional,
    plainDatabases,
  }: {
    readonly store: Pick<ConnectionStore, 'list' | 'get'>;
    readonly dataAccess: Parameters<typeof openEditorSession>[0];
    readonly history: QueryHistory;
    readonly optional?: Pick<OptionalService, 'addOns'>;
    readonly plainDatabases?: Pick<PlainDatabases, 'acquire' | 'close' | 'peek'>;
  },
  results: { current: ResultsView },
  service: Pick<LanguageService, 'tokenize'>,
  explorer: ExplorerPort,
): QueryEditors {
  // The connections of the optional modules follow those of the lakes (#185); their sessions open in the module.
  const modules = (): ModuleConnectionRef[] =>
    optionalConnections.list().map((connection) => ({ kind: 'module', ...connection }));
  // What the modules gave each session, and the count of the changes of it (#397): a change closes the sessions that the
  // modules would now give something else, not those it does not touch (#424); a session that was opening across a change
  // opens again, so that none keeps what a module gave before.
  const given = new WeakMap<
    SqlSession,
    { readonly profile: ConnectionProfile; readonly signature: string }
  >();
  let changes = 0;
  // A DuckDB database without DuckLake is shared with the explorer (#512). One that DuckDB invalidated closes: the explorer
  // opens it again, and so does the next run.
  const reopen = async (id: string): Promise<void> => {
    if (explorer.status(id) !== 'connected') return plainDatabases?.close(id);
    await explorer.disconnect(id);
    explorer.connect(id);
  };
  // The other side of Copy to Connection or of Data Compare in the shared database (#512): a lake, or the file of another
  // DuckDB connection, read-only, or the lake that the document writes to.
  const attachmentOf = async (
    attach: SessionAttachment & { readonly profile: ConnectionProfile },
  ): Promise<PlainAttachment> => {
    const { profile } = attach;
    if (profile.kind !== 'plain') {
      const lake = {
        access: await dataAccess(profile, undefined),
        alias: attach.alias,
        scope: attach.dataPath,
      };
      return lakeAttachment({ ...lake, atSnapshot: false }, profile.name, attach.writable === true);
    }
    const { path } = profile;
    const problem = plainSourceProblem(profile.name, {
      inMemory: path === undefined,
      heldWritable: plainDatabases?.peek(profile.id)?.readOnly === false,
    });
    if (problem !== undefined || path === undefined) throw new AantjeError('QUERY_FAILED', problem ?? '');
    return databaseAttachment(path, attach.alias, profile.name);
  };
  const openPlain = async (
    profile: PlainProfile,
    attach: (SessionAttachment & { readonly profile: ConnectionProfile }) | undefined,
  ): Promise<SqlSession> => {
    if (!plainDatabases) throw new Error('The DuckDB databases are not there yet.');
    const attachments = attach ? [await attachmentOf(attach)] : [];
    const database = await plainDatabases.acquire(profile);
    return openPlainSession({
      lease: { database, release: () => undefined },
      invalidated: () => void reopen(profile.id),
      attachments,
    });
  };
  const openSession = async (
    profile: ConnectionProfile,
    mode: SessionMode,
    signal: AbortSignal,
    attach?: SessionAttachment & { readonly profile: ConnectionProfile },
  ): Promise<SqlSession> => {
    if (profile.kind === 'plain') return openPlain(profile, attach);
    const at = changes;
    const addOns = (await optional?.addOns({ place: 'editor', connection: connectionOf(profile) })) ?? [];
    const session = await openEditorSession(dataAccess, profile, mode, signal, attach, addOns);
    if (at !== changes) {
      await session.close();
      return openSession(profile, mode, signal, attach);
    }
    // A session that got nothing keeps what it has: a transaction is not rolled back for what a module could give later (#397).
    if (addOns.length > 0) given.set(session, { profile, signature: addOnsSignature(addOns) });
    return session;
  };
  /** Whether the modules would now give a session another statement or catalog than they gave it (#424). */
  const differs = async (session: SqlSession): Promise<boolean> => {
    const known = given.get(session);
    if (!known) return false;
    const now = (await optional?.addOns({ place: 'editor', connection: connectionOf(known.profile) })) ?? [];
    return addOnsSignature(now) !== known.signature;
  };
  const editors = new QueryEditors({
    profiles: {
      list: () => [...store.list(), ...modules()],
      get: (id) => store.get(id) ?? modules().find((connection) => connection.id === id),
    },
    openModuleSession: (connection, signal) =>
      optionalConnections.openSession(connection.id, 'editor', signal),
    tokenize: (text) => service.tokenize(text),
    openSession,
    results: {
      begin: (target, script) => results.current.begin(target, script),
      event: (target, event) => results.current.event(target, event),
      end: (target, summary) => results.current.end(target, summary),
      reveal: (target) => results.current.reveal(target),
    },
    explorer,
    ui: createQueryUi(),
    maxRows: () => maxRowsOf(vscode.workspace.getConfiguration('aantje').get<unknown>('sql.maxRows')),
    runSettings: () => runSettingsOf((key) => vscode.workspace.getConfiguration('aantje').get<unknown>(key)),
    history,
  });
  optionalConnections.onDidChange(() => {
    changes += 1;
    void editors.profilesChanged((session) => differs(session));
  });
  return editors;
}
