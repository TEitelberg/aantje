// The graph of the Dependencies page in its column mode: each object of the picture is a box of its columns, and lines
// run from a source column to the view column built from it. The boxes keep the places of the object mode.
import { groupBy } from '../order';
import type { NodeKind } from './graph';
import type { ColumnUse } from './lineage-scope';
import { nameAt } from './model';
import type { DependenciesData } from './model';
import { picture } from './picture';
import type { PictureInput } from './picture';

/** A row of a box: the head with the name of the object, or one of its columns. */
export interface ColumnItem {
  readonly node: number;
  readonly kind: NodeKind;
  /** An index into the columns of the lineage; undefined for the head. */
  readonly column: number | undefined;
  readonly name: string;
  /** The column of the layout, along the data flow. */
  readonly x: number;
  /** In rows, centred on 0 in the column of the layout. */
  readonly y: number;
  readonly faint: boolean;
}

/** The data flows from the column `from` into the view column `to`; indexes into `items`. */
export interface ColumnLink {
  readonly from: number;
  readonly to: number;
  readonly use: ColumnUse;
}

export interface ColumnPicture {
  readonly items: readonly ColumnItem[];
  readonly links: readonly ColumnLink[];
}

/** The height of a row of a box, in pixels at the true size of the graph (`y` counts these rows). */
export const ROW_HEIGHT = 22;
/** A row is drawn this much lower than its place, so that the rows of a box do not touch. */
export const ROW_INSET = 2;
/**
 * The pixels between the last row of a box and the head of the next one in the same column of the graph, as drawn. At
 * least 25 are asked for, also with the thick frame of a selection, which reaches 1.5 pixels out.
 */
export const BOX_GAP = 28;

// The rows between two boxes, from the pixels above: the distance of two rows less the room that a row takes.
const GAP = (BOX_GAP + ROW_HEIGHT - ROW_INSET) / ROW_HEIGHT - 1;

/** The boxes of the objects of the picture with the columns that the lineage of the report holds. */
export function columnPicture(data: DependenciesData, input: PictureInput): ColumnPicture {
  const lineage = data.lineage;
  if (!lineage) return { items: [], links: [] };
  const columnsOf = groupBy(
    lineage.columns.map((column, index) => ({ node: column.node, index })),
    ({ node }) => node,
    ({ index }) => index,
  );
  const boxes = picture(data, input).items.flatMap((item) =>
    item.node === undefined ? [] : [{ ...item, node: item.node, columns: columnsOf.get(item.node) ?? [] }],
  );
  const items: ColumnItem[] = [];
  const itemOf = new Map<number, number>();
  for (const stack of groupBy(boxes, ({ column }) => column).values()) {
    const ordered = stack.toSorted((a, b) => a.row - b.row);
    const height = ordered.reduce((sum, box) => sum + 1 + box.columns.length, 0) + GAP * (ordered.length - 1);
    let y = -(height - 1) / 2;
    for (const box of ordered) {
      const kind = data.nodes[box.node]?.kind ?? 'table';
      const base = { node: box.node, kind, x: box.column, faint: box.faint };
      items.push({ ...base, column: undefined, name: nameAt(data, box.node), y });
      for (const column of box.columns) {
        y++;
        itemOf.set(column, items.length);
        items.push({ ...base, column, name: lineage.columns[column]?.name ?? '', y });
      }
      y += 1 + GAP;
    }
  }
  const links = lineage.edges.flatMap(({ from, to, use }) => {
    const [user, source] = [itemOf.get(from), itemOf.get(to)];
    return user === undefined || source === undefined ? [] : [{ from: source, to: user, use }];
  });
  return { items, links };
}

/**
 * The picture with only the columns of `standing` (indexes into the columns of the lineage) at full strength: every
 * other column is faint besides the ones that were already, and the head of an object stands out as long as one of its
 * columns does. The places stay as they are. Without a set the picture is returned as it is.
 */
export function standOutColumns(
  shown: ColumnPicture,
  standing: ReadonlySet<number> | undefined,
): ColumnPicture {
  if (!standing) return shown;
  const nodes = new Set(
    shown.items.flatMap(({ node, column }) => (column !== undefined && standing.has(column) ? [node] : [])),
  );
  return {
    links: shown.links,
    items: shown.items.map((item) => {
      const out = item.column === undefined ? nodes.has(item.node) : standing.has(item.column);
      return out || item.faint ? item : { ...item, faint: true };
    }),
  };
}
