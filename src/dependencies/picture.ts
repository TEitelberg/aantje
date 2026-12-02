import { groupBy } from '../order';
import type { DependencyEdge, NodeKind } from './graph';
import { brokenName, nameAt } from './model';
import type { DependenciesData } from './model';

/** What the graph of one object shows: the objects connected to it, or every object with dependencies. */
export type GraphReach = 'connected' | 'all';
export const GRAPH_REACHES: readonly GraphReach[] = ['connected', 'all'];

/** What the graph draws: the objects, or their columns (an object report with a column lineage). */
export type GraphMode = 'objects' | 'columns';

export interface PictureInput {
  readonly reach: GraphReach;
}

/** A box of the graph: an object of the data, or a name that no object has. */
export interface PictureItem {
  /** An index into `nodes`; undefined for a missing name. */
  readonly node: number | undefined;
  readonly kind: NodeKind | 'missing';
  readonly name: string;
  /** Along the data flow: 0 uses nothing the graph shows, the others stand right of all they use. */
  readonly column: number;
  /** Centred on 0 in its column. */
  readonly row: number;
  /** Not connected to the object of the report (Show all), or outside what stands out (`standOut`); drawn faint. */
  readonly faint: boolean;
}

/** The data flows from `from` into `to`: the object read or called, then the one that uses it; indexes into `items`. */
export interface PictureEdge {
  readonly from: number;
  readonly to: number;
  readonly kind: DependencyEdge['kind'] | 'missing';
}

export interface Picture {
  readonly items: readonly PictureItem[];
  readonly edges: readonly PictureEdge[];
}

/**
 * The objects connected to `start` by dependencies in either direction, over any number of steps: what it uses and
 * what uses it, what those use and what uses them, and so on; `start` included. Each object is visited once, so a cycle
 * ends where it comes back.
 */
export function connectedComponent(
  edges: readonly Pick<DependencyEdge, 'from' | 'to'>[],
  start: number,
): ReadonlySet<number> {
  const next = groupBy(
    edges.flatMap(({ from, to }): (readonly [number, number])[] => [
      [from, to],
      [to, from],
    ]),
    ([at]) => at,
    ([, other]) => other,
  );
  const found = new Set([start]);
  const open = [start];
  for (let at = open.pop(); at !== undefined; at = open.pop()) {
    for (const other of next.get(at) ?? []) {
      if (!found.has(other)) {
        found.add(other);
        open.push(other);
      }
    }
  }
  return found;
}

// What `starts` reach in `steps` steps or fewer along `next`; the starts themselves too.
function within(
  next: ReadonlyMap<number, readonly number[]>,
  starts: Iterable<number>,
  steps: number,
): Set<number> {
  const found = new Set(starts);
  let level = [...found];
  for (let step = 0; step < steps && level.length > 0; step++) {
    const following: number[] = [];
    for (const at of level) {
      for (const other of next.get(at) ?? []) {
        if (!found.has(other)) {
          found.add(other);
          following.push(other);
        }
      }
    }
    level = following;
  }
  return found;
}

/**
 * What stands out around the objects `starts` (or the columns of a lineage, which have the same edges): the objects
 * that they depend on through any chain and the objects that depend on them through any chain, each at most `depth`
 * steps away, in the direction of the data, and the starts themselves: what the tables Depends on and Used by of an
 * object list at that depth. A chain is followed in its own direction only, so another object that reads the same table
 * (a sibling) stays out. An edge `from` uses `to`. Each object is visited once per direction, so a cycle ends where it
 * comes back.
 */
export function lineageSet(
  edges: readonly Pick<DependencyEdge, 'from' | 'to'>[],
  starts: Iterable<number>,
  depth: number,
): ReadonlySet<number> {
  const first = [...starts];
  const dependsOn = groupBy(
    edges,
    ({ from }) => from,
    ({ to }) => to,
  );
  const usedBy = groupBy(
    edges,
    ({ to }) => to,
    ({ from }) => from,
  );
  return new Set([...within(dependsOn, first, depth), ...within(usedBy, first, depth)]);
}

// The column of each box: one more than the largest column of what it uses. An edge back into a cycle is ignored.
function columnsOf(count: number, uses: ReadonlyMap<number, readonly number[]>): number[] {
  const columns: (number | undefined)[] = Array.from({ length: count });
  const open = new Set<number>();
  const place = (item: number): number => {
    const known = columns[item];
    if (known !== undefined) return known;
    open.add(item);
    let column = 0;
    for (const used of uses.get(item) ?? []) {
      if (!open.has(used)) column = Math.max(column, place(used) + 1);
    }
    open.delete(item);
    columns[item] = column;
    return column;
  };
  return columns.map((_, item) => place(item));
}

// The row of each box: the first column in node order, the others by the mean row of what they use.
function rowsOf(columns: readonly number[], uses: ReadonlyMap<number, readonly number[]>): number[] {
  const rows: number[] = Array.from({ length: columns.length }, () => 0);
  const last = Math.max(-1, ...columns);
  for (let column = 0; column <= last; column++) {
    const items = columns.flatMap((at, item) => (at === column ? [item] : []));
    const weight = (item: number): number => {
      const used = (uses.get(item) ?? []).filter((other) => (columns[other] ?? 0) < column);
      return used.length === 0 ? 0 : used.reduce((sum, other) => sum + (rows[other] ?? 0), 0) / used.length;
    };
    const order = column === 0 ? items : items.toSorted((a, b) => weight(a) - weight(b) || a - b);
    order.forEach((item, index) => {
      rows[item] = index - (order.length - 1) / 2;
    });
  }
  return rows;
}

/**
 * The graph as boxes in columns along the data flow. For an object it holds every object connected to it
 * (`connectedComponent`), and on Show all every other object of the data, faint. For the lake or a schema it holds every
 * object of the data. The names that no object has hang on the objects that name them. What stands out around a
 * selected or hovered object is not the layout's business: `standOut` fades the rest.
 */
export function picture(data: DependenciesData, input: PictureInput): Picture {
  const near = data.target === null ? undefined : connectedComponent(data.edges, data.target);
  const shown =
    near && input.reach === 'connected'
      ? [...near].sort((a, b) => a - b)
      : data.nodes.map((_, index) => index);
  const itemOf = new Map(shown.map((node, item) => [node, item]));
  const boxes: Omit<PictureItem, 'column' | 'row'>[] = shown.map((node) => ({
    node,
    kind: data.nodes[node]?.kind ?? 'table',
    name: nameAt(data, node),
    faint: near !== undefined && !near.has(node),
  }));
  const edges: PictureEdge[] = data.edges.flatMap(({ from, to, kind }) => {
    const [user, used] = [itemOf.get(from), itemOf.get(to)];
    return user === undefined || used === undefined ? [] : [{ from: used, to: user, kind }];
  });
  const missing = new Map<string, number>();
  for (const broken of data.broken) {
    const user = itemOf.get(broken.from);
    if (user === undefined) continue;
    const name = brokenName(broken);
    const key = `${broken.kind}:${name}`;
    const faint = boxes[user]?.faint ?? false;
    let item = missing.get(key);
    const box = item === undefined ? undefined : boxes[item];
    if (item === undefined) {
      item = boxes.length;
      missing.set(key, item);
      boxes.push({ node: undefined, kind: 'missing', name, faint });
    } else if (box && !faint) {
      // A name stands out as soon as one object that stands out names it.
      boxes[item] = { ...box, faint: false };
    }
    edges.push({ from: item, to: user, kind: 'missing' });
  }
  const uses = groupBy(
    edges,
    (edge) => edge.to,
    (edge) => edge.from,
  );
  const columns = columnsOf(boxes.length, uses);
  const rows = rowsOf(columns, uses);
  return {
    items: boxes.map((box, item) => ({ ...box, column: columns[item] ?? 0, row: rows[item] ?? 0 })),
    edges,
  };
}

/**
 * The picture with only the objects of `standing` (indexes into the nodes) at full strength: every other object is
 * faint besides the ones that were already. A name that no object has stands out as soon as one object that stands out
 * names it. The places stay as they are. Without a set the picture is returned as it is.
 */
export function standOut(shown: Picture, standing: ReadonlySet<number> | undefined): Picture {
  if (!standing) return shown;
  const items = shown.items.map((item) =>
    item.node === undefined || item.faint || standing.has(item.node) ? item : { ...item, faint: true },
  );
  // A name stands out unless every object that names it is faint.
  const users = groupBy(
    shown.edges.filter(({ kind }) => kind === 'missing'),
    ({ from }) => from,
    ({ to }) => to,
  );
  return {
    edges: shown.edges,
    items: items.map((item, index) =>
      item.node === undefined
        ? { ...item, faint: (users.get(index) ?? []).every((user) => items[user]?.faint ?? true) }
        : item,
    ),
  };
}
