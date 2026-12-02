/// <reference lib="dom" />
// The graph of the Dependencies page: draws the picture of the data, reports the objects (or columns) clicked, and
// stands out the selection, or while nothing is selected what the pointer is over. In the column mode each object is a
// box of its columns, with lines between the columns.
import { empty } from '../shell/blocks';
import { drawChart } from '../shell/charts';
import type { Chart } from '../shell/charts';
import { el } from '../shell/dom';
import { isHighContrast } from '../shell/palette';
import type { Theme } from '../shell/theme';
import { columnGraphHeight, columnGraphOption } from './column-graph-option';
import { graphHeight, graphOption } from './graph-option';
import type { ChartSize } from './graph-option';
import { aboutOf, isShown, layoutOf, sameSubject, standOutFor, subjectAt } from './highlight';
import type { Layout, Subject } from './highlight';
import type { DependenciesData } from './model';
import type { GraphMode, GraphReach } from './picture';

/** What a graph shows and stands out: the page's choices, which `mark` changes without a new layout. */
export interface GraphView {
  /** What the graph of an object holds. */
  readonly reach: GraphReach;
  /** The objects, or their columns. */
  readonly mode: GraphMode;
  /** How many steps of dependencies stand out around the selected or hovered object or column. */
  readonly depth: number;
  /** The selection, which has the thick frame; the rest of the graph fades unless it stands out for it. */
  readonly selected: Subject | undefined;
}

export interface GraphPane {
  readonly element: HTMLElement;
  /** Draws the graph anew; `frame` zooms to fit what is not faint. */
  draw(data: DependenciesData, view: GraphView, theme: Theme, frame?: boolean): void;
  /**
   * Draws the selection and the depth of `view` on the graph as it is: the places and the zoom stay, unless `frame` zooms
   * to fit what is not faint. Another `reach` or `mode` needs `draw`.
   */
  mark(view: GraphView, frame?: boolean): void;
  resize(): void;
  /** Takes the chart down, while another tab shows. */
  clear(): void;
}

/** `onSelect` gets what was clicked, `onZoom` what was double-clicked; a missing name is no object. */
export function graphPane(
  emptyText: (data: DependenciesData) => string,
  onSelect: (subject: Subject) => void,
  onZoom: (subject: Subject) => void,
): GraphPane {
  const element = el('section', 'graph');
  let chart: Chart | undefined;
  let box: HTMLElement | undefined;
  let drawn:
    | { readonly data: DependenciesData; view: GraphView; readonly theme: Theme; readonly layout: Layout }
    | undefined;
  // What the pointer is over, and what the chart stands out for now: the pointer redraws only when that changes.
  let hovered: Subject | undefined;
  let about: Subject | undefined;

  // The size of the chart, which a frame and the first view of the column graph need; the box is in the page when the
  // chart is drawn or updated.
  const size = (): ChartSize | undefined =>
    box && box.clientWidth > 0 && box.clientHeight > 0
      ? { width: box.clientWidth, height: box.clientHeight }
      : undefined;
  // A selection that the graph does not draw (an object that Connected leaves out) selects nothing.
  const selectedNow = (): Subject | undefined =>
    drawn?.view.selected && isShown(drawn.layout, drawn.view.selected) ? drawn.view.selected : undefined;
  // `initial`: the graph is drawn anew, which the column graph needs to place a graph that is larger than the chart.
  const option = (frame: boolean, initial = false) => {
    if (!drawn) return undefined;
    const { data, view, theme, layout } = drawn;
    const selected = selectedNow();
    about = aboutOf(selected, hovered);
    const shown = standOutFor(layout, data, about, view.depth);
    const common = { target: data.target, frame, size: size() };
    return shown.mode === 'objects'
      ? graphOption(
          {
            ...common,
            picture: shown.picture,
            selected: selected?.node,
            contrast: isHighContrast(theme.mode),
          },
          theme.palette,
        )
      : columnGraphOption({ ...common, picture: shown.picture, selected, initial }, theme.palette);
  };
  const subjectOf =
    (then: (subject: Subject) => void) =>
    (index: number): void => {
      const subject = drawn && subjectAt(drawn.layout, index);
      if (subject) then(subject);
    };
  // The pointer enters a box or leaves it; the chart is drawn only when what stands out changes.
  const hover = (index: number | undefined): void => {
    hovered = index === undefined || !drawn ? undefined : subjectAt(drawn.layout, index);
    if (!sameSubject(aboutOf(selectedNow(), hovered), about)) refresh(false);
  };
  function refresh(frame: boolean): void {
    const next = option(frame);
    if (next) chart?.update(next);
  }

  const clear = (): void => {
    chart?.dispose();
    chart = undefined;
    box = undefined;
    hovered = undefined;
    about = undefined;
  };

  return {
    element,
    draw(data, view, theme, frame = false) {
      clear();
      const layout = layoutOf(data, view.mode, view.reach);
      drawn = { data, view, theme, layout };
      if (layout.picture.items.length === 0) {
        element.replaceChildren(empty(emptyText(data)));
        return;
      }
      const chartBox = el('div', 'chart');
      const height =
        layout.mode === 'objects' ? graphHeight(layout.picture) : columnGraphHeight(layout.picture);
      chartBox.style.height = `${height}px`;
      element.replaceChildren(chartBox);
      box = chartBox;
      const next = option(frame, true);
      if (next) {
        chart = drawChart(
          chartBox,
          theme.chart,
          next,
          undefined,
          subjectOf(onSelect),
          subjectOf(onZoom),
          hover,
        );
      }
    },
    mark(view, frame = false) {
      if (!drawn || !chart) return;
      drawn.view = view;
      refresh(frame);
    },
    resize: () => chart?.resize(),
    clear,
  };
}
