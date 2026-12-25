// The tools of aantje's MCP server. Those that read the catalog never connect a connection and never write; a
// connection that is not connected in the explorer says so. Free of the VS Code API.
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import * as z from 'zod';
import type { ConnectionProfile } from '../connections/profile';
import type { DataAccess } from '../data/types';
import type { SqlParser } from '../dependencies/parser';
import { answer, CONNECTION, SCHEMA } from './answer';
import type { AnswerEnv } from './answer';
import { openCatalog, openLake } from './catalog';
import type { CatalogSource } from './catalog';
import { registerEditorTools } from './editor-tools';
import type { EditorPort } from './editor-tools';
import { registerExecuteTools } from './execute-tools';
import type { ExecuteToolsEnv } from './execute-tools';
import { registerFunctionHelp } from './function-help';
import { registerIcebergTools } from './iceberg';
import type { IcebergToolsEnv } from './iceberg';
import { optionalMcp } from '../optional/mcp';
import { describeObject, DESCRIPTION, listObjects, OBJECT_KINDS, OBJECTS } from './objects';
import { registerNotes, registerPrompts } from './prompts';
import { registerShowResult } from './show-result';
import { ADVICE, maintenanceAdvice, STATISTICS, tableStatistics } from './reports';

export interface McpCatalogEnv extends CatalogSource, AnswerEnv {
  /** The parser of view and macro SQL, for the dependencies. */
  readonly parser: SqlParser;
  /** The access of the dry runs of the Maintenance Advisor; it never asks for a sign-in. */
  readonly dataAccess: (profile: ConnectionProfile) => Promise<DataAccess>;
  readonly now?: () => Date;
  /** The tools that hand a statement to DuckDB, and open_sql; without it the server only reads the catalog. */
  readonly execute?: ExecuteToolsEnv;
  /** The state of the syncs to Iceberg, and the request of a sync that the user confirms in VS Code. */
  readonly iceberg?: IcebergToolsEnv;
  /** The SQL editors of VS Code, for editor_context and run_in_editor; needs `execute`. */
  readonly editors?: EditorPort;
  /** The guide of the ask_data prompt (`skills/ask-data/SKILL.md`); without it there is no such prompt. */
  readonly askData?: () => string | undefined;
  /** The guide of the load_files prompt (`skills/load-files/SKILL.md`); without it there is no such prompt. */
  readonly loadFiles?: () => string | undefined;
  /** The page of show_result (dist/mcp-app.html); without it there is no show_result. */
  readonly resultApp?: () => string | undefined;
}

const CONNECTIONS = z.object({
  connections: z.array(
    z.object({
      name: z.string(),
      kind: z
        .string()
        .describe(
          'postgres, sqlite, duckdb or quack for a DuckLake; plain for a DuckDB database without DuckLake (a file or one in memory); the name of the module for a connection of a module.',
        ),
      connected: z.boolean(),
      folders: z
        .array(z.string())
        .optional()
        .describe(
          'The folders of the Files folder of a DuckDB database without DuckLake, where its files are.',
        ),
    }),
  ),
});

const READ_ONLY = { readOnlyHint: true, openWorldHint: false } as const;

/** The tools, the prompts and the resource of a session of the server. */
export function registerCatalogTools(server: McpServer, shared: McpCatalogEnv): void {
  // The calls of the session name its client in the MCP Query History, as its `initialize` named it.
  const env: McpCatalogEnv = { ...shared, client: () => server.server.getClientVersion()?.name };
  server.registerTool(
    'list_connections',
    {
      title: 'List connections',
      description:
        'The connections of aantje, DuckLake catalogs and DuckDB databases without DuckLake: name, kind, whether the explorer has it connected, and the folders of the files of a DuckDB database. The other tools work only on connected connections. Never returns a password, token or key.',
      inputSchema: z.object({}),
      outputSchema: CONNECTIONS,
      annotations: READ_ONLY,
    },
    () =>
      answer(env, { tool: 'list_connections' }, () => ({
        connections: [
          ...env.profiles().map((profile) => ({
            name: profile.name,
            kind: profile.kind,
            connected: env.catalog(profile.id) !== undefined,
            // Where the files of a DuckDB database are, for the skill load-files (#558); a folder holds no secret.
            ...(profile.kind === 'plain' && profile.fileRoots?.length
              ? { folders: [...profile.fileRoots] }
              : {}),
          })),
          // A connection of a module has no lake to connect: its tools open its session when they need it.
          ...(env.modules?.() ?? []).map((connection) => ({
            name: connection.name,
            kind: connection.module,
            connected: true,
          })),
        ],
      })),
  );

  server.registerTool(
    'list_objects',
    {
      title: 'List objects',
      description:
        'The schemas of a connected lake with their tables (rows, files, size), views and macros, at the snapshot that the explorer shows. Pass schema to list one schema only.',
      inputSchema: z.object({ connection: CONNECTION, schema: SCHEMA.optional() }),
      outputSchema: OBJECTS,
      annotations: READ_ONLY,
    },
    (args, { signal }) =>
      answer(env, { tool: 'list_objects', connection: args.connection, args }, async () =>
        listObjects(await openCatalog(env, args.connection), args.schema, signal),
      ),
  );

  server.registerTool(
    'describe_object',
    {
      title: 'Describe a table, view or macro',
      description:
        'One table, view or macro of a connected lake at the snapshot that the explorer shows: columns with SQL types, comments, partitioning, sort order and tags of a table; the SQL of a view or macro; the lineage of the columns of a view (the table and view columns each is built from, through any depth of views, and how: direct, derived, filter, join, group); and its dependencies (what it reads or calls, what reads or calls it, at any depth, and names its SQL does not resolve).',
      inputSchema: z.object({
        connection: CONNECTION,
        schema: SCHEMA,
        name: z.string().describe('The name of the table, view or macro.'),
        kind: z
          .enum(OBJECT_KINDS)
          .optional()
          .describe('Needed only when a table or view and a macro share the name.'),
      }),
      outputSchema: DESCRIPTION,
      annotations: READ_ONLY,
    },
    (args, { signal }) =>
      answer(env, { tool: 'describe_object', connection: args.connection, args }, async () =>
        describeObject(await openCatalog(env, args.connection), env.parser, args, signal),
      ),
  );

  server.registerTool(
    'table_statistics',
    {
      title: 'Table statistics',
      description:
        "The Statistics report of a table at the snapshot that the explorer shows, read from the catalog: rows, data and delete files, file sizes, partitions and how evenly they are filled, each column's null ratio, minimum and maximum, and the growth over the snapshots.",
      inputSchema: z.object({
        connection: CONNECTION,
        schema: SCHEMA,
        table: z.string().describe('The name of the table.'),
      }),
      outputSchema: STATISTICS,
      annotations: READ_ONLY,
    },
    (args, { signal }) =>
      answer(env, { tool: 'table_statistics', connection: args.connection, args }, async () =>
        tableStatistics(await openLake(env, args.connection, 'table_statistics'), args, signal),
      ),
  );

  server.registerTool(
    'maintenance_advice',
    {
      title: 'Maintenance advice',
      description:
        "The Maintenance Advisor of a connected lake, or of one schema: the dry runs of Expire Snapshots, Clean Up Old Files and Delete Orphaned Files, and recommendations which of aantje's maintenance scripts to run (merge, rewrite, flush per table) with impact, effort and risk. It reads the newest snapshot, changes nothing, and can take a while on a large store.",
      inputSchema: z.object({
        connection: CONNECTION,
        schema: SCHEMA.optional().describe('Limits the table recommendations to one schema.'),
      }),
      outputSchema: ADVICE,
      annotations: READ_ONLY,
    },
    (args, { signal }) =>
      answer(env, { tool: 'maintenance_advice', connection: args.connection, args }, async () => {
        const catalog = await openLake(env, args.connection, 'maintenance_advice');
        const access = await env.dataAccess(catalog.profile);
        return maintenanceAdvice(catalog, access, args.schema, env.now?.() ?? new Date(), signal);
      }),
  );

  if (env.execute) {
    registerExecuteTools(server, { ...env, ...env.execute });
    registerFunctionHelp(server, { ...env, ...env.execute });
    if (env.resultApp) registerShowResult(server, { ...env, ...env.execute, resultApp: env.resultApp });
    if (env.editors) {
      registerEditorTools(server, {
        ...env,
        port: env.editors,
        tokenizer: env.execute.tokenizer,
        sampleRows: env.execute.sampleRows,
      });
    }
  }
  if (env.iceberg) registerIcebergTools(server, { ...env, ...env.iceberg });
  // The tools of the optional modules; none in a build without one. They are registered when a session starts: a module
  // that fails there loses its tools, not the session.
  try {
    optionalMcp.register(server, env);
  } catch (error) {
    env.log.error('MCP: an optional module could not register its tools.', error);
  }
  registerPrompts(server, { askData: env.askData, loadFiles: env.loadFiles });
  registerNotes(server);
}
