import type {
  ColumnInfo,
  ColumnTagEntry,
  MacroInfo,
  MacroParameter,
  PartitionColumn,
  PlainCatalogFacts,
  PartitioningInfo,
  ResolvedChange,
  SchemaInfo,
  SnapshotInfo,
  SortExpression,
  SortOrderInfo,
  TableConstraint,
  TableIndex,
  TableInfo,
  TagEntry,
  ViewInfo,
} from '../catalog/model';
import type { ConnectionKind, ConnectionProfile } from '../connections/profile';
import type { RelationColumn } from '../data/types';
import type { FileEntry } from '../files/listing';
import { codeBlock, inlineCode, markdownText, withoutInvisible } from '../markdown';
import { count, formatBytes, formatDuration } from '../shell/numbers';
import { describeAction } from '../catalog/changes';
import { describeChanges, formatUtc } from '../snapshot';
import { isObject } from '../guards';
import type { CallStatus, McpHistoryEntry } from '../mcp/history';
import type { Favorite, HistoryEntry, HistoryStatus } from '../sql/history';
import type { ConnectionNotice, ConnectionState } from './refs';

// Descriptions and Markdown tooltips of the explorer nodes; pure.

const integer = new Intl.NumberFormat('en-US');

export function connectionDescription(kind: ConnectionKind, state: ConnectionState): string {
  switch (state.status) {
    case 'disconnected':
      return kind;
    case 'connecting':
      return `${kind} · connecting…`;
    case 'error':
      return `${kind} · connection failed`;
    case 'connected':
      return state.plain
        ? [kind, ...plainFacts(state.plain)].join(' · ')
        : [kind, state.specVersion && `DuckLake ${state.specVersion}`, snapshotLabel(state)]
            .filter(Boolean)
            .join(' · ');
  }
}

/** A DuckDB database without DuckLake: the engine, and where the database is when it is not in a file (#512). */
export function plainFacts(plain: PlainCatalogFacts): string[] {
  return [`DuckDB ${plain.version}`, ...(plain.inMemory ? ['in memory'] : [])];
}

export function connectionTooltip(
  profile: ConnectionProfile,
  state: ConnectionState,
  notice?: ConnectionNotice,
): string {
  const facts = [
    profile.kind === 'postgres'
      ? `Server: ${inlineCode(`${profile.host}:${profile.port}/${profile.database}`)}`
      : profile.kind === 'quack'
        ? `Server: ${inlineCode(`${profile.host}:${profile.port}`)}`
        : profile.path === undefined
          ? 'Database: in memory'
          : `File: ${inlineCode(profile.path)}`,
    ...(profile.environment === undefined ? [] : [`Environment: ${markdownText(profile.environment.label)}`]),
  ];
  if (state.status === 'connected' && state.plain) {
    facts.push(`Engine: DuckDB ${state.plain.version}`, `Database: ${inlineCode(state.plain.catalog)}`);
  } else if (state.status === 'connected') {
    if (state.specVersion) {
      facts.push(`DuckLake specification: ${state.specVersion}`);
    }
    facts.push(`Snapshot: ${snapshotLabel(state)}`);
    if (state.snapshot !== 'latest' && state.latestSnapshot !== undefined) {
      facts.push(`Latest snapshot: @${state.latestSnapshot}`);
    }
  }
  return blocks(
    `**${markdownText(profile.name)}** (${profile.kind})`,
    list(facts),
    // aantje's own Markdown, without text of the catalog.
    notice?.tooltip,
    state.error && markdownText(state.error),
  );
}

export function schemaTooltip(schema: SchemaInfo): string | undefined {
  return schema.comment ? blocks(inlineCode(schema.name), markdownText(schema.comment)) : undefined;
}

/** The row count, prefixed with `~` when approximate (see `APPROXIMATE_ROWS`). */
export function tableDescription(table: TableInfo): string {
  const { rows, approximate } = table.stats;
  return `${approximate ? '~' : ''}${integer.format(rows)} ${rows === 1 ? 'row' : 'rows'}`;
}

const APPROXIMATE_ROWS =
  'Approximate: a compacted data file or a delete file covers later snapshots too, so the count can be too high or too low. Rows in data files only; inlined rows are not included.';

export function tableTooltip(schema: SchemaInfo, table: TableInfo): string {
  const { rows, files, sizeBytes, approximate } = table.stats;
  return blocks(
    inlineCode(`${schema.name}.${table.name}`),
    table.comment && markdownText(table.comment),
    list([
      `Rows in data files (inlined rows not included): ${approximate ? '~' : ''}${integer.format(rows)}`,
      `Data files: ${integer.format(files)}`,
      `Size: ${formatBytes(sizeBytes)}`,
    ]),
    approximate && APPROXIMATE_ROWS,
  );
}

// The definition stays out of the tooltips of views and macros: a long one fills the screen. Script as CREATE shows it.
export function viewTooltip(schema: SchemaInfo, view: ViewInfo): string {
  return blocks(
    `${inlineCode(`${schema.name}.${view.name}`)} (view, dialect ${markdownText(view.dialect)})`,
    view.comment && markdownText(view.comment),
  );
}

/** A leaf below a folder; the model assigns its id. */
export interface TreeDetail {
  readonly label: string;
  readonly description?: string;
  /** Markdown. */
  readonly tooltip?: string;
  readonly icon: string;
}

export function columnDescription(column: Pick<ColumnInfo, 'type' | 'nullable'>): string {
  return column.nullable ? column.type : `${column.type} NOT NULL`;
}

export function viewColumnTooltip(schema: SchemaInfo, view: ViewInfo, column: RelationColumn): string {
  return blocks(
    inlineCode(`${schema.name}.${view.name}.${column.name}`),
    list([`Type: ${inlineCode(column.type)}`, `Nullable: ${column.nullable ? 'yes' : 'no'}`]),
  );
}

export function columnTooltip(
  schema: SchemaInfo,
  table: TableInfo,
  path: readonly string[],
  column: ColumnInfo,
): string {
  const facts = [`Type: ${inlineCode(column.type)}`, `Nullable: ${column.nullable ? 'yes' : 'no'}`];
  if (column.defaultValue !== null) {
    facts.push(`Default: ${inlineCode(column.defaultValue)}`);
  }
  return blocks(
    inlineCode([schema.name, table.name, ...path].join('.')),
    column.comment && markdownText(column.comment),
    list(facts),
  );
}

// `scalar (net, rate := 1.19)`: parameters of the first implementation.
export function macroDescription(macro: MacroInfo): string {
  const parameters = macro.implementations[0]?.parameters ?? [];
  return `${macro.kind} (${parameters.map(parameterText).join(', ')})`;
}

function parameterText({ name, type, defaultValue }: MacroParameter): string {
  return `${name}${type === null ? '' : ` ${type}`}${defaultValue === null ? '' : ` := ${defaultValue}`}`;
}

export function macroTooltip(schema: SchemaInfo, macro: MacroInfo): string {
  return blocks(
    `${inlineCode(`${schema.name}.${macro.name}`)} (${macro.kind} macro)`,
    ...macro.implementations.map(({ dialect, parameters }) =>
      blocks(
        `Dialect: ${markdownText(dialect)}`,
        parameters.length > 0 &&
          `Parameters: ${parameters.map((p) => inlineCode(parameterText(p))).join(', ')}`,
      ),
    ),
  );
}

export function partitioningTooltip(partitioning: PartitioningInfo): string {
  return `Partitioning since snapshot @${partitioning.beginSnapshot}.`;
}

// The icon of each kind of constraint (#553).
const CONSTRAINT_ICONS: Readonly<Record<TableConstraint['type'], string>> = {
  'PRIMARY KEY': 'key',
  UNIQUE: 'symbol-key',
  'FOREIGN KEY': 'references',
  CHECK: 'check',
};

/** A key or check of a table of a DuckDB database without DuckLake: its name, kind and columns, and DuckDB's text. */
export function constraintDetail(
  schema: SchemaInfo,
  table: TableInfo,
  constraint: TableConstraint,
): TreeDetail {
  return {
    label: constraint.name,
    description:
      constraint.type === 'CHECK' ? constraint.text : `${constraint.type} (${constraint.columns.join(', ')})`,
    tooltip: blocks(
      inlineCode(`${schema.name}.${table.name}.${constraint.name}`),
      codeBlock(constraint.text, 'sql'),
    ),
    icon: CONSTRAINT_ICONS[constraint.type],
  };
}

/** An index of a table of a DuckDB database without DuckLake: its name, its expressions and its `CREATE INDEX`. */
export function indexDetail(schema: SchemaInfo, table: TableInfo, index: TableIndex): TreeDetail {
  return {
    label: index.name,
    description: `${index.unique ? 'UNIQUE ' : ''}${index.expressions}`,
    tooltip: blocks(
      `${inlineCode(`${schema.name}.${index.name}`)} on ${inlineCode(table.name)}`,
      ...(index.comment === null ? [] : [markdownText(index.comment)]),
      ...(index.sql === null ? [] : [codeBlock(index.sql, 'sql')]),
    ),
    icon: 'list-ordered',
  };
}

export function partitionDetail(schema: SchemaInfo, table: TableInfo, column: PartitionColumn): TreeDetail {
  const path = column.path.join('.');
  return {
    label: path,
    description: column.transform,
    tooltip: blocks(
      inlineCode(`${schema.name}.${table.name}.${path}`),
      list([`Transform: ${inlineCode(column.transform)}`]),
    ),
    icon: 'split-horizontal',
  };
}

export function sortOrderTooltip(sortOrder: SortOrderInfo): string {
  return `Sort order since snapshot @${sortOrder.beginSnapshot}.`;
}

export function sortDetail(schema: SchemaInfo, table: TableInfo, sort: SortExpression): TreeDetail {
  const nulls = sort.nullOrder.replaceAll('_', ' ');
  return {
    label: sort.expression,
    description: `${sort.direction} ${nulls}`,
    tooltip: blocks(
      inlineCode(`${schema.name}.${table.name}`),
      list([
        `Expression: ${inlineCode(sort.expression)}`,
        `Direction: ${inlineCode(sort.direction)}`,
        `Null order: ${inlineCode(nulls)}`,
      ]),
    ),
    icon: 'sort-precedence',
  };
}

export function tableTagDetail(schema: SchemaInfo, table: TableInfo, tag: TagEntry): TreeDetail {
  return {
    label: tag.key,
    description: tag.value,
    tooltip: blocks(inlineCode(`${schema.name}.${table.name}`), tagFacts(tag)),
    icon: 'tag',
  };
}

export function columnTagDetail(schema: SchemaInfo, table: TableInfo, tag: ColumnTagEntry): TreeDetail {
  const path = tag.path.join('.');
  return {
    label: path,
    description: `${tag.key}: ${tag.value}`,
    tooltip: blocks(inlineCode(`${schema.name}.${table.name}.${path}`), tagFacts(tag)),
    icon: 'tag',
  };
}

function tagFacts({ key, value }: TagEntry): string {
  return list([`Tag: ${inlineCode(key)}`, `Value: ${inlineCode(value)}`]);
}

export function snapshotDescription(snapshot: SnapshotInfo): string {
  return formatUtc(snapshot.time);
}

export function snapshotTooltip(snapshot: SnapshotInfo): string {
  return snapshotFacts(
    `@${snapshot.id}`,
    snapshot,
    `Changes: ${markdownText(describeChanges(snapshot.changes))}`,
  );
}

/** What the Snapshots folder lists, when it is not simply every snapshot: the newest of how many, or all of them. */
export function snapshotsFolderText(
  limit: number | 'all',
  total: number | undefined,
): { readonly description?: string; readonly tooltip?: string } {
  if (limit === 'all') {
    return {
      ...(total === undefined ? {} : { description: `all ${count(total)}` }),
      tooltip:
        'All snapshots are listed. Refresh lists only the newest again, as many as the setting `aantje.explorer.snapshotLimit` says.',
    };
  }
  if (total === undefined || total <= limit) return {};
  return {
    description: `newest ${count(limit)} of ${count(total)}`,
    tooltip: `The newest ${count(limit)} snapshots are listed (setting \`aantje.explorer.snapshotLimit\`). **Show All Snapshots** lists all ${count(total)}.`,
  };
}

function snapshotFacts(
  title: string,
  { time, author, commitMessage }: { time: string; author: string | null; commitMessage: string | null },
  changes: string,
): string {
  return blocks(
    inlineCode(title),
    list([`Time: ${formatUtc(time)}`, ...(author === null ? [] : [`Author: ${inlineCode(author)}`])]),
    changes,
    commitMessage && `Commit message: ${markdownText(commitMessage)}`,
  );
}

export const QUERY_HISTORY_TOOLTIP =
  'The statements that this aantje ran on this connection in the SQL editor, on this machine, newest first. Queries of other users and tools are not in it.';

export const FAVORITES_TOOLTIP =
  'The statements of the Query History that you kept as favourites. They stay when the history rotates or is cleared.';

// The longest label of a statement; the tooltip has all of it.
const QUERY_LABEL_LENGTH = 80;

/** The label of a statement of the Query History: on one line, without control characters, shortened. */
export function queryLabel(sql: string): string {
  const line = withoutInvisible(sql.slice(0, QUERY_LABEL_LENGTH * 4), ' ')
    .replace(/\s+/g, ' ')
    .trim();
  const characters = Array.from(line);
  return characters.length > QUERY_LABEL_LENGTH
    ? `${characters.slice(0, QUERY_LABEL_LENGTH - 1).join('')}…`
    : line;
}

/** The label of a favourite: its name of its own, else its statement, both as `queryLabel` shows them. */
export function favoriteLabel(favorite: Pick<Favorite, 'sql' | 'label'>): string {
  return queryLabel(favorite.label ?? favorite.sql);
}

const pad = (value: number): string => String(value).padStart(2, '0');
const localDay = (date: Date): string =>
  `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
const localTime = (date: Date): string => `${pad(date.getHours())}:${pad(date.getMinutes())}`;

/** The local time it started (with the day unless it is `now`'s) and how long it ran. */
export function queryDescription(entry: Pick<HistoryEntry, 'startedAt' | 'elapsedMs'>, now: number): string {
  const started = new Date(entry.startedAt);
  const day = localDay(started) === localDay(new Date(now)) ? '' : `${localDay(started)} `;
  return `${day}${localTime(started)} · ${formatDuration(entry.elapsedMs)}`;
}

const STATUS_TEXT: Readonly<Record<HistoryStatus, string>> = {
  ok: 'succeeded',
  failed: 'failed',
  cancelled: 'cancelled',
};

// The start in local time, to the second, and the duration of a statement or a tool call.
function timeLines(entry: Pick<HistoryEntry, 'startedAt' | 'elapsedMs'>): string[] {
  const started = new Date(entry.startedAt);
  return [
    `Started: ${localDay(started)} ${localTime(started)}:${pad(started.getSeconds())} (local time)`,
    `Duration: ${formatDuration(entry.elapsedMs)}`,
  ];
}

const rowLines = (entry: Pick<HistoryEntry, 'rows' | 'partial'>): string[] =>
  entry.rows === undefined
    ? []
    : [`Rows returned: ${count(entry.rows)}${entry.partial ? ' (more rows exist)' : ''}`];

/** The whole statement as code, when and how long it ran, its rows and status, and the error of a failure. */
export function queryTooltip(entry: HistoryEntry): string {
  return blocks(
    codeBlock(entry.sql, 'sql'),
    entry.cut && 'The statement is longer than 64 KiB; only its start is stored.',
    list([
      ...timeLines(entry),
      ...rowLines(entry),
      ...(entry.changed === undefined ? [] : [`Rows changed: ${count(entry.changed)}`]),
      ...Object.entries(entry.parameters ?? {}).map(
        ([name, value]) => `Parameter ${inlineCode(name)}: ${value === '' ? '(empty)' : inlineCode(value)}`,
      ),
      `Status: ${STATUS_TEXT[entry.status]}`,
    ]),
    entry.error && `Error: ${markdownText(entry.error)}`,
  );
}

export const MCP_HISTORY_TOOLTIP =
  "The tool calls of AI assistants on this connection through aantje's MCP server, on this machine, newest first. A call that names no connection, or one that is not connected, is only in the output channel.";

/** The arguments of a stored call, parsed; undefined when they were cut and no longer read as JSON. */
function parsedArgs(args: string | undefined): unknown {
  try {
    return args === undefined ? {} : (JSON.parse(args) as unknown);
  } catch {
    return undefined;
  }
}

/**
 * The label of a tool call: its statement as `queryLabel` shows it; for a tool without one, the tool and its arguments
 * as `name: value`, without the connection that the folder names.
 */
export function mcpCallLabel(entry: McpHistoryEntry): string {
  if (entry.sql !== undefined) return queryLabel(entry.sql);
  const args = parsedArgs(entry.args);
  const text = isObject(args)
    ? Object.entries(args)
        .filter(([name]) => name !== 'connection')
        .map(([name, value]) => `${name}: ${typeof value === 'string' ? value : JSON.stringify(value)}`)
        .join(', ')
    : (entry.args ?? '');
  return queryLabel(text === '' ? entry.tool : `${entry.tool} ${text}`);
}

/** The tool (when the label is its statement), the client, the local time it started and the duration. */
export function mcpCallDescription(entry: McpHistoryEntry, now: number): string {
  return [entry.sql === undefined ? '' : entry.tool, entry.client ?? '', queryDescription(entry, now)]
    .map((part) => withoutInvisible(part, ' '))
    .filter((part) => part !== '')
    .join(' · ');
}

const CALL_STATUS_TEXT: Readonly<Record<CallStatus, string>> = {
  ...STATUS_TEXT,
  refused: 'refused by aantje',
};

/** The statement or the arguments as code, the tool, the client, when and how long, its rows and status, the error. */
export function mcpCallTooltip(entry: McpHistoryEntry): string {
  const args = parsedArgs(entry.args);
  return blocks(
    entry.sql === undefined
      ? codeBlock(args === undefined ? (entry.args ?? '') : JSON.stringify(args, null, 2), 'json')
      : codeBlock(entry.sql, 'sql'),
    entry.cut &&
      `The ${entry.sql === undefined ? 'arguments are' : 'statement is'} longer than 64 KiB; only the start is stored.`,
    list([
      `Tool: ${inlineCode(entry.tool)}`,
      ...(entry.client === undefined ? [] : [`Client: ${markdownText(entry.client)}`]),
      ...timeLines(entry),
      ...rowLines(entry),
      `Status: ${CALL_STATUS_TEXT[entry.status]}`,
    ]),
    entry.error && `Error: ${markdownText(entry.error)}`,
  );
}

/** One change of a snapshot: the catalog's object name and what happened to it. */
export function changeDetail(change: ResolvedChange): TreeDetail {
  const name = change.name === null ? undefined : [change.schemaName, change.name].filter(Boolean).join('.');
  return {
    label: name ?? change.raw,
    description: change.object === null ? undefined : describeAction(change.action, change.object),
    tooltip: `Stored as ${inlineCode(change.raw)}.`,
    icon: 'diff',
  };
}

function snapshotLabel({ snapshot, latestSnapshot }: ConnectionState): string {
  return snapshot === 'latest' ? `@${String(latestSnapshot)}` : `@${snapshot} (pinned)`;
}

function blocks(...parts: (string | false | null | undefined)[]): string {
  return parts.filter(Boolean).join('\n\n');
}

function list(items: readonly string[]): string {
  return items.map((item) => `- ${item}`).join('\n');
}

export const FILES_TOOLTIP =
  'The storage of the lake, read-only. Lists what the storage shows to the sign-in of the connection, without the data files of the lake.';

/** The path as code, then the size in bytes and the time of the last change in UTC. */
export function fileTooltip(entry: FileEntry): string {
  const facts = [
    ...(entry.size === undefined
      ? []
      : [`Size: ${integer.format(entry.size)} bytes (${formatBytes(entry.size)})`]),
    ...(entry.modified === undefined
      ? []
      : [`Last change: ${formatUtc(new Date(entry.modified).toISOString())}`]),
  ];
  return blocks(inlineCode(entry.path), facts.length > 0 ? list(facts) : undefined);
}

/** A root: its path, and why it is not listed with this connection. */
export function fileRootTooltip(root: string, problem: string | undefined): string {
  return blocks(inlineCode(root), problem && markdownText(problem));
}
