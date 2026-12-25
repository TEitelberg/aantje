// show_result with an MCP App (ui://aantje/result, #538, #568): the page in the chat gets the rows through result_rows, a
// tool that only the app may call; the model gets the columns, with rows only up to aantje.mcp.maxRows. A client that
// renders no MCP Apps gets none of it, since it would show the user nothing (#537 brings it aantje's results panel).
// Free of the VS Code API.
import { randomUUID } from 'node:crypto';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { EXTENSION_ID, RESOURCE_MIME_TYPE } from '@modelcontextprotocol/ext-apps/server';
import * as z from 'zod';
import { answer, CONNECTION } from './answer';
import type { AnswerEnv } from './answer';
import { openCatalog } from './catalog';
import type { CatalogSource } from './catalog';
import { readRows } from './execute';
import type { ExecuteToolsEnv } from './execute-tools';

export const RESULT_URI = 'ui://aantje/result';
/** The results a session keeps for its page, and how long. */
const KEEP = 20;
const KEEP_MS = 30 * 60_000;
/** The rows of one call of result_rows. */
const PAGE = 500;

export interface ShowResultEnv extends ExecuteToolsEnv, CatalogSource, AnswerEnv {
  /** The page of the app (dist/mcp-app.html); undefined when the extension lacks it. */
  readonly resultApp: () => string | undefined;
}

type Rows = Awaited<ReturnType<typeof readRows>>;
interface Kept extends Rows {
  readonly at: number;
  readonly connectionId: string;
  readonly title?: string;
}

/** Whether the client of the session renders MCP Apps (`extensions["io.modelcontextprotocol/ui"].mimeTypes`). */
export function rendersApps(capabilities: { extensions?: Record<string, unknown> } | undefined): boolean {
  const ui = capabilities?.extensions?.[EXTENSION_ID] as { mimeTypes?: unknown } | undefined;
  return Array.isArray(ui?.mimeTypes) && ui.mimeTypes.includes(RESOURCE_MIME_TYPE);
}

export function registerShowResult(server: McpServer, env: ShowResultEnv): void {
  const kept = new Map<string, Kept>();
  const keep = (result: Kept): string => {
    for (const [id, old] of kept) if (result.at - old.at > KEEP_MS) kept.delete(id);
    while (kept.size >= KEEP) kept.delete(kept.keys().next().value as string);
    const id = randomUUID();
    kept.set(id, result);
    return id;
  };
  const page = server.registerResource(
    'aantje result',
    RESULT_URI,
    { title: 'Result of show_result', mimeType: RESOURCE_MIME_TYPE },
    () => {
      const html = env.resultApp();
      if (html === undefined) throw new Error('The page of the result is missing from the extension.');
      return {
        contents: [
          {
            uri: RESULT_URI,
            mimeType: RESOURCE_MIME_TYPE,
            text: html,
            _meta: { ui: { prefersBorder: true } },
          },
        ],
      };
    },
  );

  const show = server.registerTool(
    'show_result',
    {
      title: 'Show a result',
      description:
        "Runs one statement that reads, in a read-only session of aantje, and shows its result to the user as a table in the chat, with more rows on request and a button that opens the statement in aantje's SQL editor. The answer names the columns and holds rows only up to aantje.mcp.maxRows, so do not claim values you did not get; the user sees all rows. Use it to show the answer to a question about the data; use explain first to check that the statement binds.",
      inputSchema: z.object({
        connection: CONNECTION,
        sql: z.string().describe('Exactly one SQL statement that reads.'),
        title: z.string().optional().describe('A short title above the table.'),
      }),
      annotations: { readOnlyHint: true, openWorldHint: true },
      _meta: { ui: { resourceUri: RESULT_URI }, 'ui/resourceUri': RESULT_URI },
    },
    (args, { signal }) =>
      answer(
        env,
        { tool: 'show_result', connection: args.connection, statement: args.sql, args },
        async () => {
          const catalog = await openCatalog(env, args.connection);
          const result = await readRows(env, catalog, args.sql, env.resultRows(), signal);
          const resultId = keep({
            ...result,
            at: Date.now(),
            connectionId: catalog.profile.id,
            title: args.title,
          });
          const limit = env.sampleRows();
          return {
            connection: result.connection,
            statement: result.statement,
            resultId,
            columns: result.columns,
            ...(limit > 0
              ? {
                  rowCount: result.rows.length,
                  truncated: result.truncated,
                  rows: result.rows.slice(0, limit),
                }
              : {}),
          };
        },
      ),
  );
  const forPage = registerPageTools(server, env, kept);
  // Off until the client says at its initialize that it renders MCP Apps. Without them show_result would show the user
  // nothing, and the page tools would go to the model, which could read rows through them while aantje.mcp.maxRows is 0.
  const all = [page, show, ...forPage];
  for (const item of all) item.disable();
  const previous = server.server.oninitialized;
  server.server.oninitialized = () => {
    previous?.();
    if (rendersApps(server.server.getClientCapabilities())) for (const item of all) item.enable();
  };
}

/** The tools that only the page of a result calls. */
function registerPageTools(server: McpServer, env: ShowResultEnv, kept: ReadonlyMap<string, Kept>) {
  const forApp = { ui: { visibility: ['app'] } };
  const rows = server.registerTool(
    'result_rows',
    {
      title: 'Rows of a shown result',
      description: 'For the page of show_result only: rows of a result that show_result keeps.',
      inputSchema: z.object({
        resultId: z.string(),
        offset: z.number().int().min(0).default(0),
        count: z.number().int().min(1).max(PAGE).default(PAGE),
      }),
      annotations: { readOnlyHint: true, openWorldHint: false },
      _meta: forApp,
    },
    (args) => {
      const result = kept.get(args.resultId);
      if (!result) {
        return {
          content: [
            { type: 'text' as const, text: 'aantje keeps this result no longer; run show_result again.' },
          ],
          isError: true,
        };
      }
      const page = result.rows.slice(args.offset, args.offset + args.count);
      return {
        content: [{ type: 'text' as const, text: `${page.length} rows from row ${args.offset + 1}.` }],
        structuredContent: {
          title: result.title ?? null,
          connection: result.connection,
          statement: result.statement,
          elapsedMs: result.elapsedMs,
          columns: result.columns,
          rows: page,
          offset: args.offset,
          total: result.rows.length,
          truncated: result.truncated,
        },
      };
    },
  );
  const open = server.registerTool(
    'open_result_in_editor',
    {
      title: 'Open a shown result in a SQL editor',
      description:
        'For the page of show_result only: opens the statement of a kept result in a new SQL editor of aantje; runs nothing.',
      inputSchema: z.object({ resultId: z.string() }),
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
      _meta: forApp,
    },
    async (args) => {
      const result = kept.get(args.resultId);
      if (!result) {
        return {
          content: [{ type: 'text' as const, text: 'aantje keeps this result no longer.' }],
          isError: true,
        };
      }
      await env.openSql(result.connectionId, result.statement);
      return { content: [{ type: 'text' as const, text: 'Opened.' }] };
    },
  );
  return [rows, open];
}
