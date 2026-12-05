/// <reference lib="dom" />
// The statistics of the columns in the header of a grid (grid-client.js): a row below the names and filters with, for
// each column, a histogram and lines of a label and a value; the toggle in the toolbar; and the line between the toolbar
// and the grid that says where the computing stands. DuckDB computes the figures in the extension; the page computes
// nothing over the rows. Every name and value is written as text, the histograms as SVG elements.
import { el } from '../shell/dom';
import type { Shape } from '../shell/svg-icon';
import { approximateCount, count, groupedPlural } from '../shell/numbers';
import type { GridColumn } from '../data/types';
import { coverLine, cutNotice, facts, summaryMarkdown, TOP_VALUES, valueShares } from './column-summary';
import type { Bin, ColumnStats, ColumnSummary, SummaryState, ValueShare } from './column-summary';
import type { HostPort } from './grid-view';
import { binFilter, valueFilter } from './model';
import { toolIconButton } from './render';

/** What the statistics ask of their grid and of the extension. */
export interface StatisticsHooks {
  readonly columns: readonly GridColumn[];
  /** Asks the extension for the statistics. */
  readonly ask: () => void;
  /** The statistics were shown, hidden or computed: the header changed, and so did the context menu. */
  readonly changed: () => void;
  /** The rows that were read of a result that was cut; its notice stands in the line above the grid. */
  readonly cut?: number;
  /** A grid of changes has the column of the marks after the row numbers (#161); the row of statistics skips it too. */
  readonly marks?: boolean;
  /** Sets the filter of a column, for a click on one of its values; a grid without filters has none. */
  readonly filter?: (column: number, text: string) => void;
}

export interface ColumnStatistics {
  /** The toggle of the toolbar, pressed while the statistics are shown. */
  readonly toggle: HTMLButtonElement;
  /** The line between the toolbar and the grid, while the statistics are shown. */
  readonly line: HTMLElement;
  /** The row of the header with the statistics of each column, once DuckDB computed them. */
  readonly row: HTMLTableRowElement;
  /** Once the grid is on the page: statistics that are shown and not computed yet are asked for. */
  readonly placed: () => void;
  readonly receive: (state: SummaryState) => void;
  /** Whether the header shows the row of the statistics. */
  readonly showing: () => boolean;
  /** The statistics as Markdown while the header shows them, else undefined. */
  readonly markdown: () => string | undefined;
}

// Shown or hidden on this page; the extension remembers it for the next page.
let shown: boolean | undefined;

const SVG = 'http://www.w3.org/2000/svg';
const BAR_HEIGHT = 28;

// Three bars on a line: a histogram.
const STATISTICS_ICON: readonly Shape[] = [
  ['path', { d: 'M1 14.5h14' }],
  ['rect', { x: '2.5', y: '9.5', width: '3', height: '5' }],
  ['rect', { x: '6.5', y: '2.5', width: '3', height: '12' }],
  ['rect', { x: '10.5', y: '6.5', width: '3', height: '8' }],
];

/** Sets the filter of the column of a picture; undefined in a grid without filters. */
type Pick = ((text: string) => void) | undefined;

/**
 * One bar for each count, as tall as its share of the largest; `titled` gives each its title, `decorate` may make it a
 * control.
 */
function barsSvg(
  counts: readonly number[],
  label: string,
  titled: (index: number) => string,
  decorate: (rect: SVGRectElement, index: number) => void = () => undefined,
): SVGSVGElement {
  const svg = document.createElementNS(SVG, 'svg');
  const most = Math.max(1, ...counts);
  svg.setAttribute('class', 'spark');
  svg.setAttribute('viewBox', `0 0 ${counts.length * 10} ${BAR_HEIGHT}`);
  svg.setAttribute('preserveAspectRatio', 'none');
  svg.setAttribute('role', 'img');
  svg.setAttribute('aria-label', label);
  counts.forEach((held, index) => {
    const height = held === 0 ? 0 : Math.max(1, (held / most) * BAR_HEIGHT);
    const rect = document.createElementNS(SVG, 'rect');
    rect.setAttribute('x', String(index * 10 + 1));
    rect.setAttribute('width', '8');
    rect.setAttribute('y', String(BAR_HEIGHT - height));
    rect.setAttribute('height', String(height));
    const title = document.createElementNS(SVG, 'title');
    title.textContent = titled(index);
    rect.append(title);
    decorate(rect, index);
    svg.append(rect);
  });
  return svg;
}

/**
 * The bars of a histogram as an inline picture; each bar has its bound and count as a title. A bar with rows of a
 * number, date or time is a control that filters its column by the range of the bar; the lengths of a list are not.
 */
function histogramPicture(stats: ColumnStats, pick: Pick): SVGSVGElement {
  const bins: readonly Bin[] = stats.histogram ?? [];
  const unit = stats.role === 'list' ? ' elements' : '';
  const title = (index: number): string =>
    `up to ${bins[index]?.upper ?? ''}${unit}: ${count(bins[index]?.count ?? 0)} rows`;
  const uppers = bins.map((bin) => bin.upper);
  return barsSvg(
    bins.map((bin) => bin.count),
    `Histogram of ${bins.length} bars`,
    title,
    (rect, index) => {
      if (!pick || stats.role === 'list' || (bins[index]?.count ?? 0) === 0) return;
      rect.setAttribute('class', 'pick');
      bindPick(rect, binFilter(uppers, index, stats.type), title(index), pick);
    },
  );
}

/** What a part says in its tooltip: `Wien: 8,642 rows (17%)`. */
const partTitle = (part: ValueShare): string =>
  `${part.label}: ${groupedPlural(part.count, 'row')} (${part.share})`;

/** The filter that a click on a part sets: its exact value, or NULL; none for the other values or without filters. */
function filterOf(part: ValueShare, pick: Pick): string | undefined {
  if (!pick || part.kind === 'other') return undefined;
  return part.kind === 'nulls' ? 'NULL' : valueFilter(part.label, part.cut === true);
}

/**
 * Makes an element a control that sets the filter of its column, by click or by Enter and Space; the caller gives it
 * the class `pick`.
 */
function bindPick(element: Element, filter: string, label: string, pick: (text: string) => void): void {
  element.setAttribute('tabindex', '0');
  element.setAttribute('role', 'button');
  element.setAttribute('aria-label', `Filter by ${label}`);
  element.addEventListener('click', () => pick(filter));
  element.addEventListener('keydown', (event) => {
    const key = (event as KeyboardEvent).key;
    if (key !== 'Enter' && key !== ' ') return;
    event.preventDefault();
    pick(filter);
  });
}

/** An element of a picture for a part: with the class `pick` and its control when a click on it filters. */
function partElement(
  tag: 'span',
  className: string,
  part: ValueShare,
  pick: Pick,
  text?: string,
): HTMLElement {
  const filter = filterOf(part, pick);
  const made = el(tag, filter === undefined ? className : `${className} pick`.trim(), text);
  made.title = partTitle(part);
  if (filter !== undefined && pick) bindPick(made, filter, partTitle(part), pick);
  return made;
}

/** One bar per value, in the order of the values: a number, date or time of few values. */
function barsPicture(stats: ColumnStats, rows: number, pick: Pick): SVGSVGElement {
  const parts = valueShares(stats, rows);
  return barsSvg(
    parts.map((part) => part.count),
    `${parts.length} values`,
    (index) => {
      const part = parts[index];
      return part ? partTitle(part) : '';
    },
    (rect, index) => {
      const part = parts[index];
      const filter = part && filterOf(part, pick);
      if (part && filter !== undefined && pick) {
        // An SVG element has no writable className.
        rect.setAttribute('class', 'pick');
        bindPick(rect, filter, partTitle(part), pick);
      }
    },
  );
}

/**
 * One bar split by the values, the other values and the NULLs, as wide as their shares of the rows, and below it the
 * most frequent values with their shares in one line: few texts, an ENUM, a boolean, a column of one value.
 */
function sharesPicture(stats: ColumnStats, rows: number, pick: Pick): HTMLElement {
  const parts = valueShares(stats, rows);
  const box = el('div', 'spark shares');
  box.setAttribute('role', 'group');
  box.setAttribute('aria-label', parts.map((part) => `${part.label} ${part.share}`).join(', '));
  const bar = el('div', 'share-bar');
  parts.forEach((part, index) => {
    const kind = part.kind === 'value' ? (index % 2 === 0 ? 'value' : 'value alt') : part.kind;
    const segment = partElement('span', kind, part, pick);
    segment.style.flexGrow = String(part.count);
    bar.append(segment);
  });
  const caption = el('div', 'share-caption');
  parts
    .filter((part) => part.kind === 'value')
    .slice(0, TOP_VALUES)
    .forEach((part, index) => {
      if (index > 0) caption.append(' · ');
      const named = partElement('span', 'named', part, pick, part.label);
      named.append(el('span', 'share', ` ${part.share}`));
      caption.append(named);
    });
  box.append(bar, caption);
  return box;
}

/** The count of the distinct values, large: `1,439 distinct`, `50,000 unique` when every value differs. */
function distinctPicture(stats: ColumnStats, rows: number): HTMLElement {
  const distinct = stats.distinct ?? 0;
  const unique = stats.estimated !== true && distinct === rows - stats.nulls;
  const box = el('div', 'spark distinct');
  box.append(
    el('strong', undefined, approximateCount(distinct, stats.estimated)),
    el('span', undefined, unique ? 'unique' : 'distinct'),
  );
  box.title = unique
    ? `Every one of the ${count(distinct)} values differs from the others`
    : `${approximateCount(distinct, stats.estimated)} distinct values`;
  return box;
}

/** The picture of a column, as the extension chose it; as much empty space without one, so that the lines line up. */
function pictureOf(stats: ColumnStats | undefined, rows: number, pick: Pick): Element {
  switch (stats?.picture) {
    case 'histogram':
      return histogramPicture(stats, pick);
    case 'bars':
      return barsPicture(stats, rows, pick);
    case 'shares':
      return sharesPicture(stats, rows, pick);
    case 'distinct':
      return distinctPicture(stats, rows);
    case 'empty':
      return el('div', 'spark empty', 'No values');
    case undefined:
      return el('div', 'spark');
  }
}

/**
 * The cell of a column: its picture, or as much empty space, so that the lines of all columns line up; then a line for
 * each figure, the label first, the value cut in the width of the column.
 */
function statisticsCell(stats: ColumnStats | undefined, rows: number, pick: Pick): HTMLTableCellElement {
  const cell = el('td', 'stat');
  cell.append(pictureOf(stats, rows, pick));
  const list = el('dl', 'facts');
  for (const { label, value } of stats ? facts(stats, rows) : []) {
    list.append(el('dt', undefined, label), el('dd', 'cut', value));
  }
  cell.append(list);
  return cell;
}

function button(text: string, title: string, run: () => void): HTMLButtonElement {
  const made = el('button', undefined, text);
  made.title = title;
  made.addEventListener('click', run);
  return made;
}

/** The statistics of the columns of a grid, shown or hidden as the page or the extension last had them. */
export function columnStatistics(host: HostPort, hooks: StatisticsHooks): ColumnStatistics {
  shown ??= host.settings().statistics === true;
  let state: SummaryState | undefined;
  const toggle = toolIconButton(
    STATISTICS_ICON,
    'Column Statistics',
    'show or hide the statistics of each column above it, computed by DuckDB',
  );
  toggle.className = 'tool-icon statistics-toggle';
  // The warning colour of a cut result, else the quiet one.
  const line = el('div', hooks.cut === undefined ? 'stats-line' : 'stats-line banner');
  line.setAttribute('role', 'status');
  line.setAttribute('aria-live', 'polite');
  const row = el('tr', 'stats');
  // The second row of the header, while it is shown; a right-click on it offers to copy the statistics.
  row.setAttribute('aria-rowindex', '2');
  row.setAttribute('data-vscode-context', JSON.stringify({ webviewSection: 'statistics' }));
  // What the header showed last: the grid hears only of a change.
  let drawn: ColumnSummary | undefined;

  const ask = (): void => {
    state = { status: 'running' };
    render();
    hooks.ask();
  };
  // A failed computing can be tried again; a computed one says only what it covers.
  const again = (): HTMLButtonElement =>
    button('Compute again', 'Ask DuckDB for the statistics of the columns again', ask);
  const done = (): ColumnSummary | undefined =>
    shown && state?.status === 'done' ? state.summary : undefined;
  const { cut } = hooks;
  const cutSpan = (): HTMLElement[] => (cut === undefined ? [] : [el('span', 'cover', cutNotice(cut))]);

  /**
   * The one line above the grid: the cut of a result (always, while there is one), and while the statistics are shown
   * the state of their computing, merged with the cut into one message once they are computed.
   */
  function lineChildren(): HTMLElement[] {
    if (!shown || state === undefined) return cutSpan();
    switch (state.status) {
      case 'running':
        return [
          ...cutSpan(),
          el('span', 'cover', 'DuckDB computes the statistics of the columns...'),
          button('Cancel', 'Stop computing the statistics', () => host.post({ type: 'cancelCompute' })),
        ];
      case 'failed':
        return [...cutSpan(), el('span', 'cover', state.message), again()];
      case 'done':
        return [el('span', 'cover', coverLine(state.summary.cover, cut))];
    }
  }

  /** Shows the state; the grid hears when the row of the header comes, goes or shows other figures. */
  function render(): void {
    toggle.setAttribute('aria-pressed', String(shown));
    const children = lineChildren();
    line.hidden = children.length === 0;
    line.replaceChildren(...children);
    const summary = done();
    if (summary === drawn) return;
    drawn = summary;
    row.hidden = summary === undefined;
    if (summary) {
      row.replaceChildren(
        el('td', 'rn'),
        ...(hooks.marks === true ? [el('td', 'mk')] : []),
        ...hooks.columns.map((_, index) =>
          statisticsCell(
            summary.columns[index],
            summary.cover.rows,
            hooks.filter && ((text) => hooks.filter?.(index, text)),
          ),
        ),
      );
    }
    hooks.changed();
  }

  toggle.addEventListener('click', () => {
    shown = !shown;
    host.post({ type: 'statistics', shown });
    // Nothing is computed while the statistics are hidden.
    if (shown && state === undefined) ask();
    else render();
  });
  // Built with only the cut: nothing to tell the grid, which is being built.
  toggle.setAttribute('aria-pressed', String(shown));
  line.replaceChildren(...cutSpan());
  line.hidden = cut === undefined;
  row.hidden = true;
  return {
    toggle,
    line,
    row,
    // Another grid of the page may have shown or hidden the statistics meanwhile.
    placed: () => {
      if (shown && state === undefined) ask();
      else render();
    },
    receive: (next) => {
      state = next;
      render();
    },
    showing: () => done() !== undefined,
    markdown: () => {
      const summary = done();
      return summary && summaryMarkdown(summary);
    },
  };
}
