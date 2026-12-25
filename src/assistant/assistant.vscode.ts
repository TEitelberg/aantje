// Ask aantje...: opens the assistant that the user has in VS Code (GitHub Copilot's chat or Claude Code) with a question
// about a connection, a schema, a table or view, a query of a SQL editor, or its last run. The question is put into the
// input and not sent. Both assistants reach the data through aantje's MCP server.
import * as vscode from 'vscode';
import { registerGuarded } from '../command.vscode';
import type { Register } from '../command.vscode';
import { messageOf } from '../errors';
import type { ResultsRunState } from '../grid/results-model';
import type { Logger, SecretRegistry } from '../log';
import {
  ADD_TO_CLAUDE_CODE,
  CLAUDE_CODE_EXTENSION,
  claudeCodeHasServer,
  mcpEnabled,
} from '../mcp/mcp.vscode';
import { maskSecrets } from '../secrets';
import type { QueryEditors } from '../sql/editor';
import { documentKey, documentOfKey, editorOf, isSqlDocument } from '../sql/glue.vscode';
import { maskSecretStatements } from '../sql/history-mask';
import type { TreeNode } from '../tree/refs';
import { ASSISTANT_NAMES, askPrompt, chooseAssistant, claudeTakesPromptCommand } from './assistant';
import type { AskSubject, Assistant, AssistantSetting } from './assistant';

/** Copilot's chat, built into VS Code; `chat.disableAIFeatures` switches it off. */
const COPILOT_EXTENSION = 'github.copilot-chat';
const COPILOT_OPEN = 'workbench.action.chat.open';
/** Opens Claude Code in the side bar with a prompt in its input (Claude Code 2.1.330 and later; see claudeTakesPromptCommand). */
const CLAUDE_OPEN = 'claude-vscode.sidebar.open';
/** Opens Claude Code in an editor tab, with a session (undefined for a new one) and a prompt; also before 2.1.330. */
const CLAUDE_OPEN_EDITOR = 'claude-vscode.primaryEditor.open';
/** The assistant that the user chose when both are there. */
const CHOSEN = 'aantje.assistant.chosen';
const ADD = 'Add to Claude Code';
const ANYWAY = 'Ask Anyway';

export interface AskEnv {
  readonly context: vscode.ExtensionContext;
  readonly register: Register;
  readonly logger: Logger;
  readonly editors: QueryEditors;
  readonly results: {
    lastRun(key: string): ResultsRunState | undefined;
    contextRun(
      context: unknown,
    ): { readonly key: string; readonly run: ResultsRunState; readonly error?: number } | undefined;
  };
  readonly store: { get(id: string): { readonly name: string } | undefined };
  /** Masks the secrets that aantje knows. */
  readonly secrets: Pick<SecretRegistry, 'redact'>;
}

const setting = (): AssistantSetting => {
  const value = vscode.workspace.getConfiguration('aantje').get<string>('assistant');
  return value === 'copilot' || value === 'claudeCode' ? value : 'auto';
};

function available(): Record<Assistant, boolean> {
  const aiOff = vscode.workspace.getConfiguration('chat').get<boolean>('disableAIFeatures') === true;
  return {
    copilot: !aiOff && vscode.extensions.getExtension(COPILOT_EXTENSION) !== undefined,
    claudeCode: vscode.extensions.getExtension(CLAUDE_CODE_EXTENSION) !== undefined,
  };
}

/** The subject of a node of the explorer: a connected lake, a schema, a table or a view. */
function nodeSubject(
  node: TreeNode | undefined,
  name: (id: string) => string | undefined,
): AskSubject | undefined {
  const ref = node?.ref;
  const connection = ref && ref.connectionId !== '' ? name(ref.connectionId) : undefined;
  if (!ref || connection === undefined) return undefined;
  switch (ref.kind) {
    case 'connection':
      return { kind: 'connection', connection };
    case 'schema':
      return { kind: 'schema', connection, schema: ref.schema.name };
    case 'table':
      return {
        kind: 'object',
        connection,
        schema: ref.schema.name,
        name: ref.table.name,
        objectKind: 'table',
      };
    case 'view':
      return { kind: 'object', connection, schema: ref.schema.name, name: ref.view.name, objectKind: 'view' };
    default:
      return undefined;
  }
}

/** The SQL document of a command of the editor: the one of its URI (title and context menu), else the active one. */
function documentOfArg(arg: unknown): vscode.TextDocument | undefined {
  if (arg instanceof vscode.Uri) return documentOfKey(arg.toString());
  const active = vscode.window.activeTextEditor?.document;
  return active && isSqlDocument(active) ? active : undefined;
}

/** The first error of a run, with the secrets masked that aantje knows and that its statement hands over. */
function errorOf(run: ResultsRunState | undefined, redact: (text: string) => string, index?: number) {
  const statement = run?.statements.find((candidate) =>
    index === undefined ? candidate.error !== undefined : candidate.index === index,
  );
  if (!statement?.error) return undefined;
  const { hidden } = maskSecretStatements(redact(statement.sql));
  return maskSecrets(redact(statement.error.message), hidden);
}

export function registerAskAantje(env: AskEnv): vscode.Disposable[] {
  const { context, register, logger, editors, results, store, secrets } = env;
  const connectionName = (id: string): string | undefined => store.get(id)?.name;
  const redact = (text: string): string => secrets.redact(text);
  /** Claude Code had the server of aantje once in this window: it is not asked again. */
  let claudeHasServer = false;

  async function pick(): Promise<Assistant | undefined> {
    const choice = chooseAssistant(setting(), available(), context.globalState.get<Assistant>(CHOSEN));
    if (choice !== 'ask') return choice;
    const picked = await vscode.window.showQuickPick(
      (['copilot', 'claudeCode'] as const).map((assistant) => ({
        label: ASSISTANT_NAMES[assistant],
        assistant,
      })),
      {
        title: 'Ask aantje with which assistant?',
        placeHolder: 'aantje remembers the choice; the setting aantje.assistant changes it.',
      },
    );
    if (picked) await context.globalState.update(CHOSEN, picked.assistant);
    return picked?.assistant;
  }

  /** Claude Code reads aantje only when its configuration has the server: offers to add it first. */
  async function claudeReady(): Promise<boolean> {
    if (claudeHasServer) return true;
    const has = await claudeCodeHasServer();
    claudeHasServer = has === true;
    if (has !== false) return true;
    const answer = await vscode.window.showInformationMessage(
      'Claude Code does not have the MCP server of aantje yet, so it cannot read your connections. Add the server to Claude Code for your user first?',
      ADD,
      ANYWAY,
    );
    if (answer === ADD) await vscode.commands.executeCommand(ADD_TO_CLAUDE_CODE);
    return answer !== undefined;
  }

  async function open(assistant: Assistant, prompt: string): Promise<void> {
    if (assistant === 'copilot') {
      await vscode.commands.executeCommand(COPILOT_OPEN, {
        query: prompt,
        isPartialQuery: true,
        mode: 'agent',
      });
      return;
    }
    const claude = vscode.extensions.getExtension(CLAUDE_CODE_EXTENSION);
    const version = (claude?.packageJSON as { version?: unknown } | undefined)?.version;
    if (claudeTakesPromptCommand(typeof version === 'string' ? version : undefined)) {
      await vscode.commands.executeCommand(CLAUDE_OPEN, { prompt });
      return;
    }
    // Before 2.1.330 the command of the side bar takes no argument and would drop the prompt; the editor tab takes it.
    // Its URI (/open?prompt=) does too, but a browser (code-server) hands that to the desktop, so it is the last resort.
    const opened = await vscode.commands.executeCommand(CLAUDE_OPEN_EDITOR, undefined, prompt).then(
      () => true,
      (error: unknown) => {
        logger.warn(
          `Ask aantje: ${CLAUDE_OPEN_EDITOR} failed (${messageOf(error)}); opening Claude Code by its URI.`,
        );
        return false;
      },
    );
    if (opened) return;
    await vscode.env.openExternal(
      vscode.Uri.parse(
        `${vscode.env.uriScheme}://anthropic.claude-code/open?prompt=${encodeURIComponent(prompt)}`,
      ),
    );
  }

  async function ask(subject: AskSubject | undefined): Promise<void> {
    if (!subject) return;
    if (!mcpEnabled()) {
      void vscode.window.showWarningMessage(
        'The MCP server of aantje is switched off (aantje.mcp.enabled), so no assistant can read your connections. Switch it on first.',
      );
      return;
    }
    const assistant = await pick();
    if (assistant === undefined) {
      if (chooseAssistant(setting(), available()) === undefined) {
        void vscode.window.showInformationMessage(
          'Ask aantje opens GitHub Copilot or Claude Code, and neither is there in this VS Code. Install the Claude Code extension, or switch on the chat of VS Code (chat.disableAIFeatures).',
        );
      }
      return;
    }
    if (!available()[assistant]) {
      void vscode.window.showWarningMessage(
        `aantje.assistant names ${ASSISTANT_NAMES[assistant]}, which is not there in this VS Code.`,
      );
      return;
    }
    if (assistant === 'claudeCode' && !(await claudeReady())) return;
    logger.info(`Ask aantje: opening ${ASSISTANT_NAMES[assistant]} with a question (${subject.kind}).`);
    await open(assistant, askPrompt(subject));
  }

  /** The subject of the SQL document of a command of the editor or the results; undefined without one. */
  const editorSubject = (
    key: string,
    kind: 'query' | 'fix' | 'explain',
    run?: ResultsRunState,
    error?: number,
  ): AskSubject | undefined => {
    const document = documentOfKey(key);
    if (!document) return undefined;
    const id = editors.connectionOf(key);
    const connection = id === undefined ? undefined : connectionName(id);
    const base = { editor: editorOf(document).name, ...(connection !== undefined && { connection }) };
    if (kind !== 'fix') return { kind, ...base };
    const message = errorOf(run ?? results.lastRun(key), redact, error);
    return { kind, ...base, ...(message !== undefined && { error: message }) };
  };

  const fromEditor = (kind: 'query' | 'fix' | 'explain') => async (arg?: unknown) => {
    const document = documentOfArg(arg);
    if (!document) {
      void vscode.window.showInformationMessage('Open a SQL editor first.');
      return;
    }
    await ask(editorSubject(documentKey(document), kind));
  };

  // A command of the context menu of the results gets the context of the page: its panel and the error there.
  const fromResults = (kind: 'fix' | 'explain') => async (arg?: unknown) => {
    const found = results.contextRun(arg);
    if (!found) {
      await fromEditor(kind)(arg);
      return;
    }
    await ask(editorSubject(found.key, kind, found.run, found.error));
  };

  return [
    register('aantje.ask', (node) => ask(nodeSubject(node, connectionName))),
    // The commands of the editor and the results get a URI or the context of the page, not a node.
    registerGuarded(logger, 'aantje.askAboutQuery', fromEditor('query')),
    registerGuarded(logger, 'aantje.askToFix', fromResults('fix')),
    registerGuarded(logger, 'aantje.askToExplain', fromResults('explain')),
  ];
}
