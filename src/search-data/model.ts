// Search Data: a value in the data of the tables of a lake, a schema or one table. DuckDB compares; this module holds the
// data of the panel, how the results of the tables add up and the texts, for the extension and the page alike.
import { count, formatBytes, formatUtc, groupedPlural, tableLabel } from '../shell/model';
import { reportHeading } from '../shell/report-heading';
import type { ReportScope } from '../shell/scope';

/** How a value matches: it holds the text, it is the text, or DuckDB's `regexp_matches` finds the pattern in it. */
export type MatchMode = 'contains' | 'whole' | 'regex';

/**
 * The columns searched: text columns (`VARCHAR`, `JSON`), the other plain columns (numbers, dates, UUIDs...) by their
 * text, and nested values (structs, lists, maps) by their JSON text.
 */
export type ColumnKind = 'text' | 'scalar' | 'nested';

export const COLUMN_KINDS: readonly ColumnKind[] = ['text', 'scalar', 'nested'];

export interface SearchOptions {
  readonly text: string;
  readonly match: MatchMode;
  readonly caseSensitive: boolean;
  /** Always holds `text`. */
  readonly kinds: readonly ColumnKind[];
}

/** What is searched: the lake, a schema (or its Tables folder) or one table. */
export type SearchScope =
  | ReportScope
  | {
      readonly kind: 'table';
      readonly id: number;
      readonly schemaId: number;
      readonly schema: string;
      readonly name: string;
    };

/** A table of the scope, with the size of its files from the catalog. */
export interface SearchTable {
  readonly id: number;
  readonly schemaId: number;
  readonly schema: string;
  readonly name: string;
  readonly sizeBytes: number;
}

/** A column of a table in which the text was found: how many rows, and a few of the values found (cut). */
export interface ColumnHit {
  readonly tableId: number;
  readonly column: string;
  readonly kind: ColumnKind;
  readonly hits: number;
  readonly values: readonly string[];
}

/** A column with hits as a search of one table reports it. */
export type ColumnFound = Omit<ColumnHit, 'tableId'>;

/** What became of one table. */
export type TableOutcome =
  | { readonly kind: 'searched'; readonly hits: readonly ColumnFound[] }
  /** The table has no column of the chosen kinds. */
  | { readonly kind: 'skipped' }
  | { readonly kind: 'notSearched'; readonly reason: 'timeout' | 'failed'; readonly message: string };

/** A table that was not searched to its end, and why. */
export interface NotSearched {
  readonly tableId: number;
  readonly reason: 'timeout' | 'failed';
  readonly message: string;
}

export type SearchStatus = 'running' | 'done' | 'cancelled' | 'failed';

/** What the extension keeps of a search and sends to the page. */
export interface SearchData {
  readonly connection: string;
  readonly scope: SearchScope;
  /** The snapshot searched, the one the tree showed. */
  readonly snapshot: number;
  /** The tree was pinned to the snapshot: Open reads the table at it. */
  readonly pinned: boolean;
  /** A DuckDB database without DuckLake (#512): `snapshot` only counts its reads, and it has no data files. */
  readonly plain?: true;
  readonly options: SearchOptions;
  /** ISO 8601 UTC. */
  readonly startedAt: string;
  readonly tables: readonly SearchTable[];
  readonly status: SearchStatus;
  /** Tables searched to their end, with or without a hit. */
  readonly searched: number;
  readonly skipped: number;
  readonly hits: readonly ColumnHit[];
  readonly notSearched: readonly NotSearched[];
  /** Why the search failed as a whole. */
  readonly message?: string;
}

export type SearchEvent =
  | { readonly type: 'table'; readonly tableId: number; readonly outcome: TableOutcome }
  | { readonly type: 'end'; readonly status: Exclude<SearchStatus, 'running'>; readonly message?: string };

/** The values of a column shown, and the characters of each. */
export const VALUES_SHOWN = 3;
export const VALUE_CHARS = 120;

/** A new search: nothing searched yet. */
export function runningData(
  start: Pick<SearchData, 'connection' | 'scope' | 'snapshot' | 'pinned' | 'plain' | 'options' | 'tables'>,
  startedAt: string,
): SearchData {
  return { ...start, startedAt, status: 'running', searched: 0, skipped: 0, hits: [], notSearched: [] };
}

function applyEvent(data: SearchData, event: SearchEvent): SearchData {
  if (event.type === 'end') {
    return {
      ...data,
      status: event.status,
      ...(event.message === undefined ? {} : { message: event.message }),
    };
  }
  const { tableId, outcome } = event;
  switch (outcome.kind) {
    case 'searched':
      return {
        ...data,
        searched: data.searched + 1,
        hits: [...data.hits, ...outcome.hits.map((hit) => ({ ...hit, tableId }))],
      };
    case 'skipped':
      return { ...data, skipped: data.skipped + 1 };
    case 'notSearched':
      return {
        ...data,
        notSearched: [...data.notSearched, { tableId, reason: outcome.reason, message: outcome.message }],
      };
  }
}

/** The data after the events; an event of another state than running changes nothing. */
export function applySearchEvents(data: SearchData, events: readonly SearchEvent[]): SearchData {
  return events.reduce((next, event) => (next.status === 'running' ? applyEvent(next, event) : next), data);
}

/** The object of the heading: the schema, the table, nothing for the lake. */
export function searchObject(scope: SearchScope): string | undefined {
  switch (scope.kind) {
    case 'lake':
      return undefined;
    case 'schema':
      return scope.name;
    case 'table':
      return tableLabel(scope);
  }
}

/** `Search Data`, `Search Data: shop`, `Search Data: shop.orders`. */
export const searchHeading = (scope: SearchScope): string =>
  reportHeading('Search Data', searchObject(scope));

export const searchTitle = (data: Pick<SearchData, 'scope' | 'connection'>): string =>
  `${searchHeading(data.scope)} · ${data.connection}`;

const MATCH_TEXT: Readonly<Record<MatchMode, string>> = {
  contains: 'contains',
  whole: 'is the whole value',
  regex: 'matches the regular expression',
};

const KIND_TEXT: Readonly<Record<ColumnKind, string>> = {
  text: 'text columns',
  scalar: 'numbers, dates and UUIDs by their text',
  nested: 'nested values by their JSON text',
};

/** `contains, case-insensitive; text columns, nested values by their JSON text`. */
export function optionsText(options: SearchOptions): string {
  const kinds = COLUMN_KINDS.filter((kind) => options.kinds.includes(kind)).map((kind) => KIND_TEXT[kind]);
  return `${MATCH_TEXT[options.match]}, ${options.caseSensitive ? 'case-sensitive' : 'case-insensitive'}; ${kinds.join(', ')}`;
}

/** The size of the files of the tables in the catalog. */
export const sizeOf = (tables: readonly Pick<SearchTable, 'sizeBytes'>[]): number =>
  tables.reduce((sum, table) => sum + table.sizeBytes, 0);

/** `12 tables, 3.4 GB of data files`; only the tables of a DuckDB database without DuckLake. */
export const costText = (tables: readonly Pick<SearchTable, 'sizeBytes'>[], plain = false): string =>
  plain
    ? groupedPlural(tables.length, 'table')
    : `${groupedPlural(tables.length, 'table')}, ${formatBytes(sizeOf(tables))} of data files`;

/** The line below the heading: what is searched for, how, where and when. */
export const subtitleText = (data: SearchData): string =>
  `${data.connection} · ${optionsText(data.options)} · ${costText(data.tables, data.plain)}${data.plain ? '' : ` · @${data.snapshot}${data.pinned ? ' (pinned)' : ''}`} · started ${formatUtc(data.startedAt)}`;

/** The tables that are done, searched or not. */
export const doneCount = (data: SearchData): number => data.searched + data.skipped + data.notSearched.length;

const tablesWithHits = (data: SearchData): number => new Set(data.hits.map((hit) => hit.tableId)).size;

/** `Searching... 12 of 40 tables · 5 hits in 3 columns of 2 tables · 1 not searched · 4 without a column to search`. */
export function progressText(data: SearchData): string {
  const done = doneCount(data);
  const state: Record<SearchStatus, string> = {
    running: `Searching... ${count(done)} of ${groupedPlural(data.tables.length, 'table')}`,
    done: `Done: ${count(data.searched)} of ${groupedPlural(data.tables.length, 'table')} searched`,
    cancelled: `Cancelled after ${count(done)} of ${groupedPlural(data.tables.length, 'table')}`,
    failed: `Failed after ${count(done)} of ${groupedPlural(data.tables.length, 'table')}`,
  };
  const rows = data.hits.reduce((sum, hit) => sum + hit.hits, 0);
  return [
    state[data.status],
    `${groupedPlural(rows, 'hit')} in ${groupedPlural(data.hits.length, 'column')} of ${groupedPlural(tablesWithHits(data), 'table')}`,
    ...(data.notSearched.length === 0 ? [] : [`${count(data.notSearched.length)} not searched`]),
    ...(data.skipped === 0 ? [] : [`${count(data.skipped)} without a column to search`]),
  ].join(' · ');
}

/** The text of the page when no column had a hit. */
export function emptyText(data: SearchData): string {
  return data.status === 'running' ? 'No hit yet.' : 'No column holds the text.';
}

/** The table of an id the data lists. */
export const tableOf = (data: Pick<SearchData, 'tables'>, id: number): SearchTable | undefined =>
  data.tables.find((table) => table.id === id);

/** `shop.orders`, or `#12` for an id the data does not list. */
export const tableName = (data: Pick<SearchData, 'tables'>, id: number): string => {
  const table = tableOf(data, id);
  return table ? tableLabel(table) : `#${id}`;
};

/** The values found, each in quotes. */
export const valuesText = (hit: Pick<ColumnHit, 'values'>): string =>
  hit.values.map((value) => JSON.stringify(value)).join(', ');
