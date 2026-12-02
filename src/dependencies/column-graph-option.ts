// The ECharts graph of the column mode: a box per object, a row per column, and lines from a source column to the view
// column built from it; the kind of use by the line (direct solid, derived dashed, a decision on rows dotted).
import { tip } from '../shell/chart-option';
import type { ChartOption } from '../shell/chart-option';
import type { Palette } from '../shell/palette';
import { ROW_HEIGHT, ROW_INSET } from './column-picture';
import type { ColumnItem, ColumnPicture } from './column-picture';
import { frameOf, kindColours, span } from './graph-option';
import type { ChartSize, FrameFit } from './graph-option';
import type { Subject } from './highlight';
import type { ColumnUse } from './lineage-scope';
import { USE_LABEL } from './lineage-view';
import { DEPENDENCIES_KIND_LABEL, KIND_SIGN } from './model';

// The room of a column of the layout, in pixels at zoom 1; a box is narrower than its column. A row is `ROW_HEIGHT`
// apart from the next and `BOX_HEIGHT` high.
const COLUMN_GAP = 300;
const BOX_WIDTH = 200;
const BOX_HEIGHT = ROW_HEIGHT - ROW_INSET;
// The pixels around a graph that is larger than the chart, where it starts.
const START_PAD = 12;

const LINE: Readonly<Record<ColumnUse, 'solid' | 'dashed' | 'dotted'>> = {
  direct: 'solid',
  derived: 'dashed',
  filter: 'dotted',
  join: 'dotted',
  group: 'dotted',
};

export interface ColumnOptionInput {
  readonly picture: ColumnPicture;
  /** The selected column, which has the thick frame, or every column of the selected object and its head. */
  readonly selected: Subject | undefined;
  /** Zoom to fit the boxes that are not faint; the zoom stays as it is otherwise. */
  readonly frame: boolean;
  /** A graph that is drawn anew: one that is larger than the chart starts at its top left. */
  readonly initial?: boolean | undefined;
  /** The size of the chart, which the zoom of a frame and the first view need. */
  readonly size?: ChartSize | undefined;
}

// A box grows with the zoom: a frame zooms in less than in the graph of the objects.
const FRAME_FIT: FrameFit = { room: [300, 40], max: 1.5 };

interface Place {
  readonly x: number;
  readonly y: number;
}

/**
 * The graph is drawn at its true size: one unit of the layout is one pixel, so the boxes keep the gaps of the layout
 * whatever the size of the chart, and after the panel is resized. ECharts fits the places into the box of the series,
 * 80 % of the chart by default; a box of the size of the places themselves, centred in the chart, is fitted at the scale
 * 1. (It widens a box without width or height by one unit on each side, so the least is 2.)
 */
function trueBox(places: readonly Place[]) {
  const [left, right] = span(places.map(({ x }) => x));
  const [top, bottom] = span(places.map(({ y }) => y));
  return {
    left: 'center',
    top: 'middle',
    width: Math.max(right - left, 2),
    height: Math.max(bottom - top, 2),
  };
}

/**
 * The centre of the first view of a graph that is larger than the chart in one direction or in both: it starts at the
 * top left, `START_PAD` pixels in, and is reached by dragging, instead of showing the middle. The place at the centre of
 * the view is the one at the centre of the chart. Undefined when the graph fits, which ECharts centres, and without the
 * size of the chart.
 */
export function startCenter(
  places: readonly Place[],
  size: ChartSize | undefined,
): [number, number] | undefined {
  if (!size || places.length === 0) return undefined;
  const [left, right] = span(places.map(({ x }) => x));
  const [top, bottom] = span(places.map(({ y }) => y));
  // The boxes reach half a box beyond their places.
  const wide = right - left + BOX_WIDTH + 2 * START_PAD > size.width;
  const tall = bottom - top + BOX_HEIGHT + 2 * START_PAD > size.height;
  if (!wide && !tall) return undefined;
  return [
    wide ? left - BOX_WIDTH / 2 - START_PAD + size.width / 2 : (left + right) / 2,
    tall ? top - BOX_HEIGHT / 2 - START_PAD + size.height / 2 : (top + bottom) / 2,
  ];
}

/** The pixel height of the graph: a row per column of the fullest stack of boxes, within limits. */
export function columnGraphHeight(picture: ColumnPicture): number {
  const ys = picture.items.map(({ y }) => y);
  const rows = ys.length === 0 ? 0 : Math.max(...ys) - Math.min(...ys) + 1;
  return Math.min(Math.max(240, rows * ROW_HEIGHT + 80), 900);
}

const fullName = (picture: ColumnPicture, item: ColumnItem | undefined): string => {
  if (!item) return '';
  const head = picture.items.find((other) => other.node === item.node && other.column === undefined);
  return item.column === undefined ? item.name : `${head?.name ?? ''}.${item.name}`;
};

/** The graph series of the column mode, at the places of the column picture. */
export function columnGraphOption(input: ColumnOptionInput, palette: Palette): ChartOption {
  const { picture, selected, frame, initial = false, size } = input;
  const colour = kindColours(palette);
  const at = (item: ColumnItem): [number, number] => [item.x * COLUMN_GAP, item.y * ROW_HEIGHT];
  const places = picture.items.map((item) => {
    const [x, y] = at(item);
    return { x, y, faint: item.faint };
  });
  const data = picture.items.map((item) => {
    const head = item.column === undefined;
    const marked =
      selected !== undefined &&
      item.node === selected.node &&
      (selected.column === undefined || item.column === selected.column);
    const [x, y] = at(item);
    return {
      x,
      y,
      symbol: 'rect',
      symbolSize: [BOX_WIDTH, BOX_HEIGHT],
      itemStyle: {
        color: palette.background,
        borderColor: colour[item.kind],
        borderWidth: marked ? 3 : head ? 2 : 1,
        opacity: item.faint ? 0.3 : 1,
      },
      label: {
        show: true,
        position: 'inside',
        color: palette.foreground,
        fontWeight: head ? 'bold' : 'normal',
        width: BOX_WIDTH - 12,
        overflow: 'truncate',
        opacity: item.faint ? 0.4 : 1,
      },
      text: head ? `${KIND_SIGN[item.kind]} ${item.name}` : item.name,
      tip: tip(fullName(picture, item), [head ? DEPENDENCIES_KIND_LABEL[item.kind] : 'column']),
    };
  });
  const links = picture.links.map(({ from, to, use }) => {
    const [source, user] = [picture.items[from], picture.items[to]];
    return {
      source: from,
      target: to,
      lineStyle: {
        color: palette.lines,
        type: LINE[use],
        opacity: source?.faint || user?.faint ? 0.15 : 0.8,
      },
      tip: tip(fullName(picture, source), [`${USE_LABEL[use]} in ${fullName(picture, user)}`]),
    };
  });
  // A frame zooms from the true size. A new graph that is larger than the chart starts at its top left; an update of
  // the same graph leaves the view as the user dragged it.
  const centre = initial && !frame ? startCenter(places, size) : undefined;
  const view = frame ? frameOf(places, FRAME_FIT, size, true) : centre && { center: centre, zoom: 1 };
  return {
    tooltip: { trigger: 'item' },
    aria: {
      label: {
        description: `Graph of ${picture.items.filter(({ column }) => column !== undefined).length} columns and ${picture.links.length} dependencies between them; the tab Columns shows them as text.`,
      },
    },
    series: [
      {
        id: 'graph',
        type: 'graph',
        layout: 'none',
        roam: true,
        scaleLimit: { min: 0.2, max: 5 },
        // The box of the places themselves: the graph is drawn at its true size, one unit a pixel.
        ...trueBox(places),
        edgeSymbol: ['none', 'arrow'],
        edgeSymbolSize: 7,
        // What stands out is the page's: the selection, or the column under the pointer while nothing is selected.
        emphasis: { disabled: true },
        label: {
          show: true,
          formatter: (params: { readonly data: { readonly text: string } }) => params.data.text,
        },
        tooltip: { formatter: (params: { readonly data: { readonly tip: string } }) => params.data.tip },
        data,
        links,
        ...(view ? { center: view.center, zoom: view.zoom } : {}),
      },
    ],
  };
}
