// The search box of a grid over all columns (#503): which rows hold its text, matched as the filter boxes match (a
// case-insensitive substring of the shown text) or as a regular expression, and where a cell holds it, to highlight
// it. Pure; the box itself is search-box.ts.
import type { GridColumn, GridData, GridValue, RowKind } from '../data/types';
import { cellText, filterRows, sortRows } from './model';
import type { GridSearch } from './model';

type Row = readonly GridValue[];

/** Where a text holds a hit: from `start` up to but not including `end`. */
export type Span = readonly [start: number, end: number];

export interface SearchTest {
  /** Whether the text of a cell holds what the box looks for. */
  readonly test: (text: string) => boolean;
  /** The hits in the text of a cell, in order and apart, to highlight. */
  readonly hits: (text: string) => readonly Span[];
}

const SPECIAL = /[.*+?^${}()|[\]\\]/g;

/** The hits of a global pattern; a hit of no characters (`^`, `x*`) is nothing to highlight. */
function spans(pattern: RegExp, text: string): Span[] {
  const found: Span[] = [];
  for (const match of text.matchAll(pattern)) {
    if (match[0] !== '') found.push([match.index, match.index + match[0].length]);
  }
  return found;
}

/**
 * The test of the search box: undefined while it is empty, and the message of the browser for a text that `.*` takes as a
 * regular expression and that is none. Both kinds ignore case, as the filter boxes do.
 */
export function searchTest(search: GridSearch): SearchTest | { readonly error: string } | undefined {
  if (search.text === '') return undefined;
  let pattern: RegExp;
  try {
    pattern = new RegExp(search.regex ? search.text : search.text.replace(SPECIAL, '\\$&'), 'gi');
  } catch (error) {
    return { error: error instanceof Error ? error.message : String(error) };
  }
  const hits = (text: string): Span[] => spans(pattern, text);
  if (search.regex) {
    const once = new RegExp(pattern.source, 'i');
    return { test: (text) => once.test(text), hits };
  }
  const needle = search.text.toLowerCase();
  return { test: (text) => text.toLowerCase().includes(needle), hits };
}

/** Whether a cell of the row that is not NULL holds the text. */
const found = (test: SearchTest, columns: readonly GridColumn[], row: Row): boolean =>
  columns.some((column, index) => {
    const value = row[index] ?? null;
    return value !== null && test.test(cellText(value, column.kind).text);
  });

/**
 * The indexes of the rows that hold the text in any column. `kinds` are the kinds of the rows of a grid of changes: a
 * hit in one row of an update keeps both, so that the row before the change stays with the row after it.
 */
export function searchIndexes(
  rows: readonly Row[],
  columns: readonly GridColumn[],
  test: SearchTest,
  kinds?: readonly RowKind[],
): number[] {
  const hit = rows.map((row) => found(test, columns, row));
  return hit.flatMap((own, index) => {
    const kind = kinds?.[index];
    const other = kind === 'update-before' ? index + 1 : kind === 'update-after' ? index - 1 : index;
    return own || hit[other] === true ? [index] : [];
  });
}

/** The rows that a grid shows; `origins` are their indexes in the data, where the search hides rows of changes. */
export interface ShownRows {
  readonly rows: readonly Row[];
  readonly origins?: readonly number[];
}

/**
 * The rows that the filters, the search box and the sort leave, all combined with AND. A grid of changes (`kinds`) has
 * no filters and keeps the order of its changes; only the search hides rows there.
 */
export function shownRows(
  data: GridData,
  kinds: readonly RowKind[] | undefined,
  view: {
    readonly filters: readonly string[];
    readonly sort: Parameters<typeof sortRows>[2];
    readonly test: SearchTest | undefined;
  },
): ShownRows {
  const { test } = view;
  if (kinds) {
    if (!test) return { rows: data.rows };
    const origins = searchIndexes(data.rows, data.columns, test, kinds);
    return { rows: origins.map((index) => data.rows[index] ?? []), origins };
  }
  const filtered = filterRows(data.rows, data.columns, view.filters);
  const searched = test ? filtered.filter((row) => found(test, data.columns, row)) : filtered;
  return { rows: sortRows(searched, data.columns, view.sort) };
}
