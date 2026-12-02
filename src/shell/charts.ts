import {
  BarChart,
  GraphChart,
  LineChart,
  LinesChart,
  PieChart,
  ScatterChart,
  TreemapChart,
} from 'echarts/charts';
import {
  AriaComponent,
  DataZoomComponent,
  GridComponent,
  LegendComponent,
  MarkLineComponent,
  TooltipComponent,
} from 'echarts/components';
import * as echarts from 'echarts/core';
import type { EChartsCoreOption } from 'echarts/core';
import { CanvasRenderer } from 'echarts/renderers';
import type { ChartOption } from './chart-option';

// The bundle keeps only what is registered here, since ECharts is large.
echarts.use([
  BarChart,
  GraphChart,
  LineChart,
  LinesChart,
  PieChart,
  ScatterChart,
  TreemapChart,
  AriaComponent,
  DataZoomComponent,
  GridComponent,
  LegendComponent,
  MarkLineComponent,
  TooltipComponent,
  CanvasRenderer,
]);

/** A chart on the page; a theme change disposes it and draws a new one. */
export interface Chart {
  resize(): void;
  /** Replaces the series; keeps the rest, including the zoom. */
  update(option: ChartOption): void;
  /** The drawing as a PNG data URL at twice the size, on `background`. */
  image(background: string): string;
  dispose(): void;
}

type PlotClick = (x: number, extend: boolean) => void;

type ItemClick = (index: number) => void;

/** The index of the data item that the pointer is over, or undefined when it has left the items. */
type ItemHover = (index: number | undefined) => void;

/**
 * Draws `option` into `element`, which must be in the document and have a size. The item callbacks get the index of a
 * data item; a click on an edge of a graph is not one, and neither is the pointer over one. `onItemHover` is told when
 * the pointer enters an item and, with undefined, when it leaves one without entering another at once.
 */
export function drawChart(
  element: HTMLElement,
  theme: Record<string, unknown>,
  option: ChartOption,
  onPlotClick?: PlotClick,
  onItemClick?: ItemClick,
  onItemDoubleClick?: ItemClick,
  onItemHover?: ItemHover,
): Chart {
  const chart = echarts.init(element, theme, { renderer: 'canvas' });
  chart.setOption(option as EChartsCoreOption);
  if (onPlotClick) {
    chart.getZr().on('click', (event) => {
      const at = [event.offsetX, event.offsetY];
      const [x] = chart.convertFromPixel({ gridIndex: 0 }, at);
      if (x !== undefined && chart.containPixel({ gridIndex: 0 }, at)) {
        onPlotClick(x, event.event.ctrlKey || event.event.metaKey);
      }
    });
  }
  for (const [name, onItem] of [
    ['click', onItemClick],
    ['dblclick', onItemDoubleClick],
  ] as const) {
    if (onItem) {
      chart.on(name, (event) => {
        if (event.dataType !== 'edge') onItem(event.dataIndex);
      });
    }
  }
  if (onItemHover) {
    // The pointer leaves one item and enters the next in one go (and an item and its label are two things to cross): the
    // leaving is told after the events that come with it, and only when no item was entered meanwhile.
    let leaving = false;
    chart.on('mouseover', (event) => {
      if (event.dataType === 'edge') return;
      leaving = false;
      onItemHover(event.dataIndex);
    });
    chart.on('mouseout', (event) => {
      if (event.dataType === 'edge') return;
      leaving = true;
      queueMicrotask(() => {
        if (leaving) {
          leaving = false;
          onItemHover(undefined);
        }
      });
    });
  }
  return {
    resize: () => chart.resize(),
    update: (next) => chart.setOption(next as EChartsCoreOption, { replaceMerge: ['series'] }),
    image: (background) => chart.getDataURL({ type: 'png', pixelRatio: 2, backgroundColor: background }),
    dispose: () => chart.dispose(),
  };
}
