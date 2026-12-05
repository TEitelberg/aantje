// A range of cells of a grid (#503): the rectangle between the cell where the marking started and the focused cell,
// its figures for the status line, as a spreadsheet shows them, and the table that its copies take. Pure: the page
// computes the figures on the loaded values, as the tooltips of a chart do.
import type { GridColumn, GridValue } from '../data/types';
import { count } from '../shell/numbers';
import { aggregate } from './chart-values';
import type { Value } from './chart-values';
import { sortRows } from './model';

type Rows = readonly (readonly GridValue[])[];

/** A cell of the shown rows: its row and the column of the data. */
export type Cell = readonly [row: number, column: number];

/** Where the marking started (`anchor`) and the focused cell, which Shift moves. One cell when both are the same. */
export interface CellRange {
  readonly anchor: Cell;
  readonly focus: Cell;
}

/** The rows and columns of a range, both ends included. */
export interface Rect {
  readonly top: number;
  readonly bottom: number;
  readonly left: number;
  readonly right: number;
}

export const rectOf = ({ anchor, focus }: CellRange): Rect => ({
  top: Math.min(anchor[0], focus[0]),
  bottom: Math.max(anchor[0], focus[0]),
  left: Math.min(anchor[1], focus[1]),
  right: Math.max(anchor[1], focus[1]),
});

/** The rectangle of the range while it holds more than one cell: only then is it marked, and has figures. */
export function markedRect(range: CellRange): Rect | undefined {
  const rect = rectOf(range);
  return rect.top !== rect.bottom || rect.left !== rect.right ? rect : undefined;
}

/** Whether a marked rectangle holds the cell. */
export const holds = (rect: Rect | undefined, row: number, column: number): boolean =>
  rect !== undefined && row >= rect.top && row <= rect.bottom && column >= rect.left && column <= rect.right;

/** The focused cell alone, in the first `rows` rows: the shown rows changed, and the range was one of other rows. */
export function collapsed(range: CellRange, rows: number): CellRange {
  const focus: Cell = [Math.min(range.focus[0], Math.max(rows - 1, 0)), range.focus[1]];
  return { anchor: focus, focus };
}

/** The marked cells as a table of their own, for the copies: the columns and the rows of the rectangle. */
export function rangeTable(
  columns: readonly GridColumn[],
  rows: Rows,
  rect: Rect,
): { readonly columns: readonly GridColumn[]; readonly rows: Rows } {
  return {
    columns: columns.slice(rect.left, rect.right + 1),
    rows: rows.slice(rect.top, rect.bottom + 1).map((row) => row.slice(rect.left, rect.right + 1)),
  };
}

/** What the status line shows for a range: the cells that are not NULL and, where some hold numbers, their figures. */
export interface RangeFigures {
  readonly count: number;
  readonly numbers?: {
    readonly sum: string;
    readonly average: string;
    readonly min: string;
    readonly max: string;
  };
}

/** The values of the marked cells that are not NULL, and the ones of them in columns of numbers. */
function valuesOf(
  columns: readonly GridColumn[],
  rows: Rows,
  rect: Rect,
): { cells: number; numbers: Value[] } {
  let cells = 0;
  const numbers: Value[] = [];
  for (const row of rows.slice(rect.top, rect.bottom + 1)) {
    for (let column = rect.left; column <= rect.right; column++) {
      const value = row[column] ?? null;
      if (value === null) continue;
      cells++;
      if (columns[column]?.kind === 'number' && typeof value !== 'boolean') {
        numbers.push({ value: Number(value), text: String(value) });
      }
    }
  }
  return { cells, numbers };
}

// The column that the smallest and the largest number are sorted in, as the grid sorts numbers: exact on their digits.
const SORTED: readonly GridColumn[] = [{ name: '', type: 'DOUBLE', kind: 'number' }];

/**
 * The figures of the marked cells. NULL is skipped, as DuckDB's aggregates skip it. The sum keeps the exact digits of
 * BIGINT, HUGEINT and DECIMAL (`aggregate` of the chart), and the average is a double of it; Min and Max are the text
 * of their cells, found as the grid sorts.
 */
export function rangeFigures(columns: readonly GridColumn[], rows: Rows, rect: Rect): RangeFigures {
  const { cells, numbers } = valuesOf(columns, rows, rect);
  if (numbers.length === 0) return { count: cells };
  const sum = aggregate(numbers, 'sum', numbers.length);
  const sorted = sortRows(
    numbers.map(({ text }) => [text]),
    SORTED,
    { column: 0, direction: 'asc' },
  );
  return {
    count: cells,
    numbers: {
      sum: sum.text,
      average: String(sum.value / numbers.length),
      min: String(sorted[0]?.[0]),
      max: String(sorted.at(-1)?.[0]),
    },
  };
}

/** `Count 6 · Sum 12.50 · Average 2.0833333333333335 · Min 1.50 · Max 3.00` */
export function figuresText(figures: RangeFigures): string {
  const { numbers } = figures;
  const parts = [`Count ${count(figures.count)}`];
  if (numbers) {
    parts.push(
      `Sum ${numbers.sum}`,
      `Average ${numbers.average}`,
      `Min ${numbers.min}`,
      `Max ${numbers.max}`,
    );
  }
  return parts.join(' · ');
}
