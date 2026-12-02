// What a graph of the Dependencies report is about: the selected object or column, the one under the pointer, and the
// objects or columns that stand out for it. Pure and free of the DOM; the graph pane only draws what this decides.
import { columnsOf } from './columns';
import type { ReportLineage } from './columns';
import { columnPicture, standOutColumns } from './column-picture';
import type { ColumnPicture } from './column-picture';
import type { DependenciesData } from './model';
import { lineageSet, picture, standOut } from './picture';
import type { GraphMode, GraphReach, Picture } from './picture';

/**
 * What a click, the pointer or the selection of a graph is about: an object, or in the column graph one of its columns.
 */
export interface Subject {
  /** An index into the nodes of the data. */
  readonly node: number;
  /** An index into the columns of the lineage; without it, every column of the object (the column graph only). */
  readonly column?: number | undefined;
}

export const sameSubject = (a: Subject | undefined, b: Subject | undefined): boolean =>
  a === b || (a !== undefined && b !== undefined && a.node === b.node && a.column === b.column);

/** A click on `target`: the selection moves to it, and a click on the selection takes it away. */
export const clicked = (selected: Subject | undefined, target: Subject): Subject | undefined =>
  sameSubject(selected, target) ? undefined : target;

/** What the graph is about: the selection, and only while there is none, what is under the pointer. */
export const aboutOf = (selected: Subject | undefined, hovered: Subject | undefined): Subject | undefined =>
  selected ?? hovered;

/**
 * The column graph starts with the column that Show Column Lineage named selected, else with every column of the object
 * of the report; none without columns.
 */
export function startColumns(data: Pick<DependenciesData, 'target' | 'lineage'>): Subject | undefined {
  const { lineage, target } = data;
  if (!lineage || target === null) return undefined;
  const named = lineage.focus === undefined ? undefined : lineage.columns[lineage.focus];
  if (lineage.focus !== undefined && named) return { node: named.node, column: lineage.focus };
  return columnsOf(lineage, target).length > 0 ? { node: target } : undefined;
}

/** The objects that stand out for `about`: it, what it depends on and what depends on it, each up to `depth` steps. */
export const objectsStanding = (
  data: Pick<DependenciesData, 'edges'>,
  about: Subject | undefined,
  depth: number,
): ReadonlySet<number> | undefined =>
  about === undefined ? undefined : lineageSet(data.edges, [about.node], depth);

/**
 * The columns that stand out for `about` by the same rule over the column lineage; the column, or every column of the
 * object. Undefined without a subject or without a column to start from, when nothing stands out.
 */
export function columnsStanding(
  lineage: Pick<ReportLineage, 'columns' | 'edges'> | undefined,
  about: Subject | undefined,
  depth: number,
): ReadonlySet<number> | undefined {
  if (!lineage || about === undefined) return undefined;
  const starts = about.column === undefined ? columnsOf(lineage, about.node) : [about.column];
  return starts.length === 0 ? undefined : lineageSet(lineage.edges, starts, depth);
}

/** The boxes of a graph as the pane draws them: the objects, or the objects with their columns. */
export type Layout =
  | { readonly mode: 'objects'; readonly picture: Picture }
  | { readonly mode: 'columns'; readonly picture: ColumnPicture };

/** The layout of the graph; the column mode needs the column lineage of the report, else it is the object mode. */
export const layoutOf = (data: DependenciesData, mode: GraphMode, reach: GraphReach): Layout =>
  mode === 'columns' && data.lineage
    ? { mode: 'columns', picture: columnPicture(data, { reach }) }
    : { mode: 'objects', picture: picture(data, { reach }) };

/** The subject of the box at `index`; none for a name that no object has. */
export function subjectAt(layout: Layout, index: number): Subject | undefined {
  if (layout.mode === 'columns') {
    const item = layout.picture.items[index];
    return item ? { node: item.node, column: item.column } : undefined;
  }
  const node = layout.picture.items[index]?.node;
  return node === undefined ? undefined : { node };
}

/** Whether the layout holds a box of the subject: an object, or a column of an object. */
export const isShown = (layout: Layout, { node, column }: Subject): boolean =>
  layout.mode === 'columns'
    ? layout.picture.items.some(
        (item) => item.node === node && (column === undefined || item.column === column),
      )
    : layout.picture.items.some((item) => item.node === node);

/**
 * The layout with only what stands out for `about` at full strength, up to `depth` steps; the others are faint. The
 * places stay as they are; without a subject the layout is returned as it is.
 */
export function standOutFor(
  layout: Layout,
  data: DependenciesData,
  about: Subject | undefined,
  depth: number,
): Layout {
  return layout.mode === 'columns'
    ? {
        mode: 'columns',
        picture: standOutColumns(layout.picture, columnsStanding(data.lineage, about, depth)),
      }
    : { mode: 'objects', picture: standOut(layout.picture, objectsStanding(data, about, depth)) };
}
