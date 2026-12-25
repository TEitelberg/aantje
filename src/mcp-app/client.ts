// The page of show_result (ui://aantje/result, #568) in the chat of a host that renders MCP Apps. It gets the id of the
// result with the tool result and the rows through result_rows, a tool that only the app may call, in the theme of the host.
import {
  App,
  applyDocumentTheme,
  applyHostFonts,
  applyHostStyleVariables,
} from '@modelcontextprotocol/ext-apps';
import type { McpUiHostContext } from '@modelcontextprotocol/ext-apps';

type Cell = string | number | boolean | null;
interface Page {
  readonly title: string | null;
  readonly connection: string;
  readonly statement: string;
  readonly elapsedMs: number;
  readonly columns: readonly { readonly name: string; readonly type: string }[];
  readonly rows: readonly (readonly Cell[])[];
  readonly offset: number;
  readonly total: number;
  readonly truncated: boolean;
}

const byId = <T extends HTMLElement>(id: string): T => document.getElementById(id) as T;
const title = byId<HTMLHeadingElement>('title');
const status = byId<HTMLDivElement>('status');
const head = byId<HTMLTableSectionElement>('head');
const body = byId<HTMLTableSectionElement>('body');
const more = byId<HTMLButtonElement>('more');
const open = byId<HTMLButtonElement>('open');

const app = new App({ name: 'aantje result', version: '0.0.1' });
let resultId: string | undefined;
let shown = 0;
let total = 0;

function applyContext(context: McpUiHostContext | undefined): void {
  if (!context) return;
  if (context.theme) applyDocumentTheme(context.theme);
  if (context.styles?.variables) applyHostStyleVariables(context.styles.variables);
  if (context.styles?.css?.fonts) applyHostFonts(context.styles.css.fonts);
}

const text = (value: Cell): string => (value === null ? 'NULL' : String(value));

function render(page: Page): void {
  if (page.offset === 0) {
    title.textContent = page.title ?? page.connection;
    head.replaceChildren();
    body.replaceChildren();
    const row = head.insertRow();
    for (const column of page.columns) {
      const cell = document.createElement('th');
      cell.textContent = column.name;
      cell.title = column.type;
      row.append(cell);
    }
  }
  for (const values of page.rows) {
    const row = body.insertRow();
    for (const value of values) {
      const cell = row.insertCell();
      cell.textContent = text(value);
      if (value === null) cell.className = 'null';
      else if (typeof value === 'number') cell.className = 'number';
    }
  }
  shown = page.offset + page.rows.length;
  total = page.total;
  status.textContent = `${page.connection}: ${shown} of ${total}${page.truncated ? '+' : ''} rows, ${page.elapsedMs} ms`;
  more.hidden = shown >= total;
}

async function rows(offset: number): Promise<void> {
  if (!resultId) return;
  const result = await app.callServerTool({ name: 'result_rows', arguments: { resultId, offset } });
  if (result.isError) {
    status.textContent = result.content.map((part) => ('text' in part ? part.text : '')).join(' ');
    return;
  }
  render(result.structuredContent as unknown as Page);
}

app.addEventListener('toolinput', (params) => {
  const args = params.arguments ?? {};
  title.textContent = typeof args.title === 'string' ? args.title : 'aantje';
  status.textContent = 'Running the statement...';
});

app.addEventListener('toolresult', (result) => {
  const content = result.structuredContent as { resultId?: unknown } | undefined;
  if (result.isError || typeof content?.resultId !== 'string') {
    status.textContent =
      result.content?.map((part) => ('text' in part ? part.text : '')).join(' ') ?? 'No result.';
    return;
  }
  resultId = content.resultId;
  open.hidden = false;
  void rows(0).catch((error: unknown) => {
    status.textContent = `result_rows failed: ${String(error)}`;
  });
});

app.addEventListener('hostcontextchanged', (context) =>
  applyContext({ ...app.getHostContext(), ...context }),
);

more.addEventListener('click', () => {
  void rows(shown);
});
open.addEventListener('click', () => {
  if (!resultId) return;
  void app.callServerTool({ name: 'open_result_in_editor', arguments: { resultId } }).then(
    (result) => {
      if (result.isError) status.textContent = 'aantje keeps this result no longer.';
    },
    (error: unknown) => {
      status.textContent = `open_result_in_editor failed: ${String(error)}`;
    },
  );
});

void app.connect().then(
  () => applyContext(app.getHostContext()),
  (error: unknown) => {
    status.textContent = `The page could not connect to the host: ${String(error)}`;
  },
);
