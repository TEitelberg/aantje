// Ask aantje...: which assistant of VS Code opens (GitHub Copilot or Claude Code) and the question it opens with. The
// question is put into the input of the assistant and not sent: the user completes or changes it. Free of the VS Code API.

export type Assistant = 'copilot' | 'claudeCode';
/** `aantje.assistant`: `auto` takes the one that is there, and asks once when both are. */
export type AssistantSetting = 'auto' | Assistant;

export const ASSISTANT_NAMES: Readonly<Record<Assistant, string>> = {
  copilot: 'GitHub Copilot',
  claudeCode: 'Claude Code',
};

/**
 * The assistant to open: the one the setting names, else the only one that is there, else the one chosen before;
 * `ask` when both are there and none was chosen, undefined when there is none.
 */
export function chooseAssistant(
  setting: AssistantSetting,
  available: Readonly<Record<Assistant, boolean>>,
  chosen?: Assistant,
): Assistant | 'ask' | undefined {
  if (setting !== 'auto') return setting;
  if (available.copilot && available.claudeCode) return chosen ?? 'ask';
  if (available.copilot) return 'copilot';
  if (available.claudeCode) return 'claudeCode';
  return undefined;
}

/** What the question is about. */
export type AskSubject =
  | { readonly kind: 'connection'; readonly connection: string }
  | { readonly kind: 'schema'; readonly connection: string; readonly schema: string }
  | {
      readonly kind: 'object';
      readonly connection: string;
      readonly schema: string;
      readonly name: string;
      readonly objectKind: 'table' | 'view';
    }
  /** The query of a SQL editor: the selection or the statement at the cursor. */
  | { readonly kind: 'query'; readonly editor: string; readonly connection?: string }
  /** The error of the last run of a SQL editor, as the user sees it; masked by the caller. */
  | { readonly kind: 'fix'; readonly editor: string; readonly connection?: string; readonly error?: string }
  /** The result of the last run of a SQL editor. */
  | { readonly kind: 'explain'; readonly editor: string; readonly connection?: string };

/** The most characters of an error that the question quotes. */
export const MAX_ERROR_CHARACTERS = 1500;

/** The first Claude Code whose command `claude-vscode.sidebar.open` takes a prompt; earlier ones take no argument. */
const CLAUDE_PROMPT_COMMAND = [2, 1, 330] as const;

/** Whether Claude Code of that version opens its side bar with a prompt; else only its URI `/open?prompt=` does. */
export function claudeTakesPromptCommand(version: string | undefined): boolean {
  const parts = /^(\d+)\.(\d+)\.(\d+)/
    .exec(version ?? '')
    ?.slice(1)
    .map(Number);
  if (!parts) return false;
  for (const [index, wanted] of CLAUDE_PROMPT_COMMAND.entries()) {
    const part = parts[index] ?? 0;
    if (part !== wanted) return part > wanted;
  }
  return true;
}

const quoted = (name: string): string => `"${name.replace(/\s+/g, ' ')}"`;

const on = (connection: string | undefined): string =>
  connection === undefined ? '' : ` on the connection ${quoted(connection)}`;

/** The tools of the assistants that ask the user a question with options to click: Claude Code's and Copilot's. */
export const CHOICE_TOOLS = ['AskUserQuestion', 'askQuestions'] as const;

/** An open question: the tools to use, what to do when the user leaves the question open, then the start of it. */
const open = (tools: string, what: string, start: string): string =>
  `Use aantje's MCP tools (${tools}). If my question below is empty or open, read ${what} first and offer me 3 to 4 concrete questions about it to pick from with your tool for multiple-choice questions (${CHOICE_TOOLS[0]} in Claude Code, ${CHOICE_TOOLS[1]} in Copilot), not as text.\n\n${start}: `;

/**
 * The question that opens in the assistant. The questions about the catalog and a query end open, for the user to
 * complete, and ask the assistant to offer questions to pick from when the user leaves them open; the ones about a run
 * are whole requests. Each names the tools of aantje's MCP server that the assistant starts with.
 */
export function askPrompt(subject: AskSubject): string {
  switch (subject.kind) {
    case 'connection':
      return open(
        'list_objects, describe_object, function_help, explain, run_in_editor',
        'its schemas and tables',
        `My question about the data of the aantje connection ${quoted(subject.connection)}`,
      );
    case 'schema':
      return open(
        'list_objects, describe_object, explain, run_in_editor',
        'its tables and views',
        `My question about the schema ${quoted(subject.schema)} of the aantje connection ${quoted(subject.connection)}`,
      );
    case 'object':
      return open(
        'describe_object first, then explain and run_in_editor',
        `the ${subject.objectKind}`,
        `My question about the ${subject.objectKind} ${subject.schema}.${subject.name} of the aantje connection ${quoted(subject.connection)}`,
      );
    case 'query':
      return open(
        'editor_context first',
        'the query',
        `My question about the query in my aantje SQL editor ${quoted(subject.editor)}${on(subject.connection)}`,
      );
    case 'fix': {
      const error = subject.error?.trim();
      const shown =
        error === undefined || error === ''
          ? ''
          : `\n\nThe error:\n${error.length > MAX_ERROR_CHARACTERS ? `${error.slice(0, MAX_ERROR_CHARACTERS)}…` : error}`;
      return `Fix the error of the last run in my aantje SQL editor ${quoted(subject.editor)}${on(subject.connection)}. Read it with aantje's editor_context, check the fix with explain, and give it to me with open_sql or run_in_editor.${shown}`;
    }
    case 'explain':
      return `Explain the result of the last run in my aantje SQL editor ${quoted(subject.editor)}${on(subject.connection)}: read it with aantje's editor_context, say what it shows, and point out what stands out.`;
  }
}
