// What aantje's MCP server tells the assistant at the start of a session, the prompts that clients offer as slash
// commands, and the resource with notes on DuckDB and DuckLake SQL that assistants often get wrong. Free of the VS Code
// API.
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import * as z from 'zod';
import { DUCKLAKE_FUNCTIONS } from '../sql/ducklake-vocabulary';

export const NOTES_URI = 'aantje://notes/duckdb-ducklake-sql';

/**
 * The instructions that come with the answer to `initialize`; clients put them into the context of the assistant.
 * Short, since they cost context in every session.
 */
export const SERVER_INSTRUCTIONS = [
  "aantje's tools read the DuckLake catalogs and the DuckDB databases without DuckLake (kind plain) that the user has connected in aantje's explorer in VS Code, as they are now.",
  'For questions about these lakes (schemas, tables, views, macros, columns, dependencies, statistics, plans, speed, maintenance, syncs to Iceberg) use these tools rather than files of the workspace such as notebooks or scripts, which can be out of date.',
  'Start with list_connections: a connection must be connected in the explorer; the tools never connect. When the user speaks of "this query", "the error" or "the result", call editor_context first.',
  `Read ${NOTES_URI} before you write SQL for a lake, and function_help for a function whose signature is not certain.`,
  'To answer a question about the data: find the objects with list_objects and describe_object, write one SELECT, check it with explain, then run it with run_in_editor so that the user sees the result, and answer only with numbers that a tool returned.',
  'To load files into a table of a DuckDB database, look at them with sample_rows (sniff_csv, DESCRIBE, parquet_schema), then hand CREATE TABLE ... AS FROM read_csv to the user with run_in_editor.',
  "None of aantje's tools changes data, objects or settings without the user: open SQL that changes something with open_sql, for the user to check and run; run_in_editor and request_iceberg_sync ask the user in VS Code first.",
  'When the request of the user is open, or a choice is due (which connection, which question, whether to run a query), offer 2 to 4 concrete options with your tool for multiple-choice questions (AskUserQuestion in Claude Code, askQuestions in Copilot) instead of asking in prose.',
].join(' ');

const connection = z.string().describe('The name of an aantje connection, as list_connections returns it.');

const user = (text: string) => ({
  messages: [{ role: 'user' as const, content: { type: 'text' as const, text } }],
});

const READ_FIRST = `Read ${NOTES_URI} before you write SQL. The tools of aantje change no data or objects by themselves: open SQL that changes something with open_sql, so that the user checks and runs it.`;

/** The text of a skill without its frontmatter (`---` lines at the start). */
export function skillBody(text: string): string {
  return text.replace(/^\uFEFF?---\r?\n[\s\S]*?\r?\n---\r?\n/, '').trim();
}

/** The guides of the prompts that hold the text of a skill of the extension; a prompt without its guide is not offered. */
export interface PromptGuides {
  /** `skills/ask-data/SKILL.md`, for the prompt ask_data. */
  readonly askData?: () => string | undefined;
  /** `skills/load-files/SKILL.md`, for the prompt load_files (#558). */
  readonly loadFiles?: () => string | undefined;
}

/** The text of a prompt: the request, then the guide of its skill, or the notes when the skill cannot be read. */
function guided(request: readonly string[], guide: string | undefined) {
  return user([...request, '', ...(guide === undefined ? [READ_FIRST] : [skillBody(guide)])].join('\n'));
}

/**
 * The prompts: why something is slow, how to make a query faster, how to extend a view, and, with the guides of the skills
 * `ask-data` and `load-files`, how to answer a question about the data and how to load files into a table (the same texts
 * that Copilot reads as skills).
 */
export function registerPrompts(server: McpServer, { askData, loadFiles }: PromptGuides = {}): void {
  if (askData) {
    server.registerPrompt(
      'ask_data',
      {
        title: 'Ask the data',
        description:
          'Answers a question about the data of a connection: finds the tables, writes and checks one SELECT, runs it where the user sees the result, and answers with the numbers it returned.',
        argsSchema: {
          question: z.string().describe('The question about the data.'),
          connection: connection.optional(),
        },
      },
      ({ question, connection: name }) =>
        guided(
          [
            name === undefined
              ? 'Answer this question about the data of an aantje connection:'
              : `Answer this question about the data of the aantje connection "${name}":`,
            '',
            question,
          ],
          askData(),
        ),
    );
  }

  if (loadFiles) {
    server.registerPrompt(
      'load_files',
      {
        title: 'Load files into a table',
        description:
          'Loads CSV, Parquet or JSON files into a table of a DuckDB database: looks at the files, proposes the table, and hands CREATE TABLE ... AS FROM read_csv (or read_parquet, read_json) to the user to run.',
        argsSchema: {
          files: z.string().describe('The files: absolute paths, a glob, a folder or URLs.'),
          connection: connection.optional(),
          table: z.string().optional().describe('The table to load into, as schema.name.'),
        },
      },
      ({ files, connection: name, table }) =>
        guided(
          [
            name === undefined
              ? 'Load these files into a table of an aantje connection:'
              : `Load these files into a table of the aantje connection "${name}":`,
            '',
            files,
            ...(table === undefined ? [] : ['', `The table: ${table}`]),
          ],
          loadFiles(),
        ),
    );
  }

  server.registerPrompt(
    'why_is_this_slow',
    {
      title: 'Why is this slow?',
      description:
        'Finds out why a view, a table scan or a statement of a DuckLake is slow, and what would help.',
      argsSchema: {
        connection,
        target: z.string().describe('A view or table as schema.name, or one SQL statement.'),
      },
    },
    ({ connection: name, target }) =>
      user(
        [
          `Find out why this is slow on the aantje connection "${name}":`,
          '',
          target,
          '',
          'If it is a view or table, read it with describe_object first and use SELECT * FROM it as the statement. Then run explain_analyze on the statement and, where the plan leaves it open, profile; where aantje offers neither (aantje.mcp.maxRows is 0), read the plan of explain instead. Read table_statistics of the tables with the slowest scans (file sizes, small files, partitioning, the ranges of the filter columns) and maintenance_advice of the lake.',
          'Answer with the concrete causes and changes: a filter that lets DuckDB skip files or partitions, a sort order, another join, a merge of small files, and so on. Name the numbers you base them on.',
          READ_FIRST,
        ].join('\n'),
      ),
  );

  server.registerPrompt(
    'optimize_query',
    {
      title: 'Optimize this query',
      description: 'Makes one SELECT statement on a DuckLake faster, checked with Analysis and Statistics.',
      argsSchema: { connection, sql: z.string().describe('One SQL statement that reads.') },
    },
    ({ connection: name, sql }) =>
      user(
        [
          `Make this statement faster on the aantje connection "${name}":`,
          '',
          sql,
          '',
          'Run explain_analyze and profile on it and read the performance tips they return; where aantje offers neither (aantje.mcp.maxRows is 0), read the plan of explain instead. Read describe_object and table_statistics of the tables it scans. Propose a faster statement that returns the same rows, check that it binds with explain, compare it with explain_analyze (or its plan with explain), and open it with open_sql.',
          READ_FIRST,
        ].join('\n'),
      ),
  );

  server.registerPrompt(
    'extend_view',
    {
      title: 'Extend this view',
      description: 'Changes the definition of a view as asked, checked with explain, and opens the script.',
      argsSchema: {
        connection,
        view: z.string().describe('The view as schema.name.'),
        wish: z.string().describe('What the view should do as well, e.g. "add the column payment_fee".'),
      },
    },
    ({ connection: name, view, wish }) =>
      user(
        [
          `Change the view ${view} of the aantje connection "${name}": ${wish}`,
          '',
          'Read the view with describe_object (its SQL and the views that use it), and the columns of the tables and views it reads. Write CREATE OR REPLACE VIEW with the change; check with explain that its SELECT binds, and say which views that use it would change too. Open the script with open_sql; do not run it.',
          READ_FIRST,
        ].join('\n'),
      ),
  );
}

/** The functions of the DuckLake extension with their parameters, one line each. */
function ducklakeFunctions(): string[] {
  return DUCKLAKE_FUNCTIONS.map(({ name, overloads }) => {
    const first = overloads[0];
    const parameters = first ? [...first.parameters.map(({ name: parameter }) => parameter)] : [];
    const named = first?.named.map(({ name: parameter }) => `${parameter} => …`) ?? [];
    return `- \`${name}(${[...parameters, ...named].join(', ')})\``;
  });
}

/** The notes as Markdown. */
export function notesText(): string {
  return [
    '# DuckDB and DuckLake SQL in aantje',
    '',
    'The SQL of aantje is DuckDB SQL (DuckDB 2.0) on a DuckLake catalog.',
    '',
    '## Names',
    '',
    '- The lake is attached as the catalog `lake`; a schema and a table are named `schema.table` (or `lake.schema.table`). The default schema is `main` where the lake has one.',
    '- Identifiers ignore the case of A to Z; quote them with double quotes ("Order Date"), strings with single quotes.',
    "- A connection of the kind `plain` is a DuckDB database without DuckLake: its catalog is the name of its file (`oog-shop` for `oog-shop.duckdb`) or `memory`, it has no snapshots and no `ducklake_*` functions, and a query reads files in place by their absolute path: `FROM read_parquet('/data/files/orders/*/*.parquet', hive_partitioning = true)`. To keep a file as a table, hand `CREATE TABLE t AS FROM read_csv('...')` to the user with open_sql or run_in_editor.",
    '',
    '## Queries',
    '',
    '- `LIMIT n` (and `OFFSET`), never `TOP n`. `FROM t` alone is a query; `SELECT * EXCLUDE (a, b)`, `SELECT * REPLACE (x * 2 AS x)`, `COLUMNS(...)`, `GROUP BY ALL`, `ORDER BY ALL` and `QUALIFY` for window functions are DuckDB SQL.',
    '- Integer division: `/` divides as a real number, `//` as an integer.',
    '- Casts: `CAST(x AS INTEGER)` or `x::INTEGER`; `TRY_CAST` gives NULL instead of an error.',
    "- Dates and times: `DATE '2026-01-31'`, `date_trunc('month', ts)`, `strftime(ts, '%Y-%m')`, `now()`.",
    '',
    '## Time travel',
    '',
    "- A table at a snapshot: `FROM sales.orders AT (VERSION => 42)` or `AT (TIMESTAMP => TIMESTAMP '2026-05-01 12:00')`.",
    '- An alias comes before `AT`: `FROM sales.orders AS o AT (VERSION => 42)`; `AT (...) AS o` does not parse.',
    "- The snapshots: `SELECT * FROM ducklake_snapshots('lake')`; the rows a range of snapshots changed: `FROM lake.sales.table_changes('orders', 40, 42)`.",
    '',
    '## Views and macros',
    '',
    '- A view is stored SQL: change it with `CREATE OR REPLACE VIEW`, which the user runs. A macro is `CREATE MACRO name(a, b) AS expression` or `AS TABLE SELECT ...`.',
    '- Views and macros that use a view change with it; describe_object lists them.',
    '',
    '## Speed',
    '',
    '- DuckDB skips data files by the min/max statistics of the filter columns and skips partitions by their values: filter on the partition columns and on columns the table is sorted by (`ALTER TABLE ... SET SORTED BY (...)`) rather than on an expression of them.',
    "- Many small files slow scans down: `CALL ducklake_merge_adjacent_files('lake')` merges them (a maintenance script of aantje). Deleted rows stay in their files until `ducklake_rewrite_data_files`.",
    '',
    '## Functions of the DuckLake extension',
    '',
    "The first argument is the catalog, `'lake'`. Those that change the lake are for the user to run.",
    '',
    ...ducklakeFunctions(),
  ].join('\n');
}

/** The resource with the notes. */
export function registerNotes(server: McpServer): void {
  server.registerResource(
    'duckdb-ducklake-sql',
    NOTES_URI,
    {
      title: 'DuckDB and DuckLake SQL in aantje',
      description:
        'What assistants often get wrong in DuckDB and DuckLake SQL: LIMIT instead of TOP, time travel with AT (VERSION => n), the ducklake_* functions, quoting.',
      mimeType: 'text/markdown',
    },
    () => ({ contents: [{ uri: NOTES_URI, mimeType: 'text/markdown', text: notesText() }] }),
  );
}
