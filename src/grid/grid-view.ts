/// <reference lib="dom" />
// The data grid in the page: the preview of a table and each result set of the results page. The rules (sorting,
// filtering, copying, the row window) are in model.ts, the range of cells in cell-range.ts, the search box in
// grid-search.ts; this file holds the state of one grid (the rows in view, the marked cells, sort, filters and search)
// and turns it into DOM.
import {
  NULL_NOT_COPIED,
  TOOLTIP_CHARS,
  cellCopyText,
  changeWording,
  clip,
  nextSort,
  restoreView,
  rowWindow,
  saveView,
  statusText,
  toCsv,
  toJson,
  toMarkdown,
  toTsv,
} from './model';
import type { RowWindow } from './model';
import { rowKindsOf } from './protocol';
import type { CopyScope, MenuCopy, PageSettings, RowsFormat, SaveFormat, WebviewMessage } from './protocol';
import {
  dataRow,
  gridTable,
  plainHeader,
  setFilterBox,
  sizerRow,
  sortMark,
  sortableHeader,
  statusLine,
  toolIconButton,
  toolbar,
} from './render';
import type { RowDrawing } from './render';
import type { ResultTab } from './result-tab';
import { collapsed, figuresText, holds, markedRect, rangeFigures, rangeTable, rectOf } from './cell-range';
import type { Cell, CellRange } from './cell-range';
import { shownRows } from './grid-search';
import type { ShownRows } from './grid-search';
import { listenToCells, paintRange } from './grid-selection';
import type { Area } from './grid-selection';
import { searchBox } from './search-box';
import type { Found } from './search-box';
import { resizableColumns } from './column-resize';
import { columnStatistics } from './column-statistics';
import { cutNotice } from './column-summary';
import { el } from '../shell/dom';
import type { Shape } from '../shell/svg-icon';
import type { GridData, GridValue } from '../data/types';

/**
 * What the page gets from VS Code: the messages to the extension, the state that survives a hidden page, and the
 * settings that the extension sent.
 */
export interface HostPort {
  post(message: WebviewMessage): void;
  getState(): unknown;
  setState(state: unknown): void;
  settings(): PageSettings;
}

/** What the grid copies itself; the statistics of the columns are copied by their own part. */
type GridCopyScope = Exclude<CopyScope, 'statistics' | 'text'>;

/** The extension of a file of each format, for the name that the save dialog proposes. */
const EXTENSIONS: Readonly<Record<SaveFormat, string>> = {
  csv: 'csv',
  json: 'json',
  markdown: 'md',
  png: 'png',
};

/** Asks the extension to save `text` in `format`, proposing `<stem>.<extension>`. */
export function saveAs(host: HostPort, format: SaveFormat, text: string, stem: string): void {
  host.post({ type: 'export', format, text, suggestedName: `${stem}.${EXTENSIONS[format]}` });
}

const FILTER_DELAY_MS = 150;
const NOTICE_MS = 2000;
// The height of a row until the drawn rows are laid out and measured.
const ROW_PX = 22;

// Two sheets, one on the other, as the codicon of copying.
const COPY_ICON: readonly Shape[] = [
  ['rect', { x: '2.5', y: '5.5', width: '8', height: '9', rx: '1' }],
  ['path', { d: 'M5.5 5.5v-3a1 1 0 0 1 1-1h6a1 1 0 0 1 1 1v8a1 1 0 0 1-1 1h-2' }],
];
// An arrow out of a tray, as the icons of exporting.
const EXPORT_ICON: readonly Shape[] = [
  ['path', { d: 'M2.5 9.5v3a2 2 0 0 0 2 2h7a2 2 0 0 0 2-2v-3' }],
  ['path', { d: 'M8 10.5v-9M4.5 5 8 1.5 11.5 5' }],
];

export interface GridOptions {
  /** Only the preview grid keeps sort and filters in the webview state. */
  readonly persist: boolean;
  /** The name that Export as File suggests, without its extension, e.g. `sales.orders`. */
  readonly fileStem: string;
  /** Asks the extension for the statistics of the columns; without it the grid has none. */
  readonly summarize?: () => void;
  /** The result set of the results page that the grid shows; the extension names it in what it asks of the grid. */
  readonly set?: number;
  /** The rows that were read of a result that was cut: its notice stands above the grid, with the statistics in one line. */
  readonly cut?: number;
}

type Rows = readonly (readonly GridValue[])[];

interface WindowedRows {
  readonly table: HTMLTableElement;
  readonly body: HTMLTableSectionElement;
  readonly scroll: HTMLElement;
  /** The cell of a row of the shown rows, while that row is drawn. */
  readonly cellAt: (row: number, column: number) => HTMLTableCellElement | undefined;
  /** The row of the shown rows and the column of the data of the drawn cell that an element of the body is in. */
  readonly cellOf: (target: EventTarget | null) => Cell | undefined;
  /** Where the rows show, below the sticky header. */
  readonly area: () => Area;
  /** The marked cells changed: the drawn rows mark them again. */
  readonly repaint: () => void;
  /** Takes new rows and draws the ones at the scroll position. */
  readonly show: (rows: Rows) => void;
  /** Draws the selected cell unless it is drawn, makes it the tab stop and focuses it. */
  readonly focusSelected: () => void;
  /** Measures a row once the rows are laid out, and draws other rows when the visible ones leave the drawn ones. */
  readonly update: () => void;
  /** The rows of the header changed: the drawn rows say their place again, and a focused cell stays clear of them. */
  readonly headChanged: () => void;
}

/** How the drawn rows look besides their values: the marked cells, and what `dataRow` needs of each row. */
interface Drawing {
  readonly paint: (cells: readonly HTMLTableCellElement[], row: number) => void;
  readonly row: (index: number) => RowDrawing;
}

/**
 * The table of a grid with only the rows near the visible ones in the page; spacers stand for the others, and a
 * hidden row with the widest row number keeps the width of the numbers. The selected cell is the one tab stop; while
 * it is not drawn, the body holds the tab stop and the focus instead. `more` are rows of the header below the names, of
 * which `headRows` are shown with the names.
 */
function windowedRows(
  data: GridData,
  headers: readonly HTMLElement[],
  selected: () => Cell,
  more: readonly HTMLTableRowElement[],
  headRows: () => number,
  drawing: Drawing,
): WindowedRows {
  const kinds = rowKindsOf(data);
  // Cells before the first data cell: the row number and, in a change grid, the row mark.
  const lead = kinds ? 2 : 1;
  const body = el('tbody');
  const { table, head, scroll, above, below } = gridTable(
    headers,
    body,
    kinds === undefined ? undefined : changeWording(data.rowMode).column,
    sizerRow(data.rows.length),
    more,
  );
  let rows: Rows = [];
  let drawn: RowWindow = { first: 0, last: 0 };
  let rowHeight = ROW_PX;
  let measured = false;
  // The widths that the user dragged the columns to (#158), for the rows on the page and the ones drawn later.
  const widths = resizableColumns(headers, lead, () => [...head.rows, ...body.rows]);

  const cellAt = (row: number, column: number): HTMLTableCellElement | undefined =>
    row < drawn.first ? undefined : body.rows[row - drawn.first]?.cells[column + lead];
  const repaint = (): void => {
    for (const row of body.rows) drawing.paint([...row.cells].slice(lead), drawn.first + row.sectionRowIndex);
  };

  function sizeSpacers(): void {
    above.style.height = `${drawn.first * rowHeight}px`;
    below.style.height = `${(rows.length - drawn.last) * rowHeight}px`;
  }

  function draw(next: RowWindow): void {
    drawn = next;
    const before = headRows();
    body.replaceChildren(
      ...rows
        .slice(next.first, next.last)
        .map((values, offset) =>
          dataRow(data, kinds, values, next.first + offset, before, drawing.row(next.first + offset)),
        ),
    );
    for (const row of body.rows) widths.apply(row);
    repaint();
    sizeSpacers();
    const cell = cellAt(...selected());
    cell?.setAttribute('tabindex', '0');
    body.tabIndex = cell === undefined && rows.length > 0 ? 0 : -1;
  }

  // The focus stays in the grid: on the selected cell, or on the body while that cell is not drawn.
  function redraw(next: RowWindow): void {
    const active = document.activeElement;
    const holding = active !== null && (active === body || active === cellAt(...selected()));
    draw(next);
    if (holding) {
      (cellAt(...selected()) ?? body).focus({ preventScroll: true });
    }
  }

  // The rows below the sticky header: a cell that gets the focus scrolls clear of it. The header keeps its height while
  // the rows scroll, so this runs once it is on the page and when its rows change.
  let fitted = -1;
  function fitHead(): void {
    const height = head.offsetHeight;
    if (height > 0 && height !== fitted) {
      fitted = height;
      scroll.style.scrollPaddingTop = `${height}px`;
    }
  }

  const counted = (): void => table.setAttribute('aria-rowcount', String(rows.length + headRows()));
  const at = (top: number, height: number) => ({ top, height, rowHeight });

  return {
    table,
    body,
    scroll,
    cellAt,
    cellOf(target) {
      const cell = target instanceof Element ? target.closest('td') : null;
      const row = cell?.closest('tr');
      return cell && row?.parentElement === body
        ? [drawn.first + row.sectionRowIndex, cell.cellIndex - lead]
        : undefined;
    },
    area() {
      // A pixel inside the edges and below the sticky header, so that a point in it is on a cell of the body.
      const box = scroll.getBoundingClientRect();
      return {
        left: box.left + 1,
        top: box.top + head.offsetHeight + 1,
        right: box.left + scroll.clientWidth - 1,
        bottom: box.top + scroll.clientHeight - 1,
      };
    },
    repaint,
    show(next) {
      rows = next;
      counted();
      redraw(rowWindow(undefined, rows.length, at(scroll.scrollTop, scroll.clientHeight)));
    },
    focusSelected() {
      const [row, column] = selected();
      if (row < drawn.first || row >= drawn.last) {
        draw(rowWindow(undefined, rows.length, at(row * rowHeight, 0)));
      }
      const cell = cellAt(row, column);
      if (cell) {
        body.tabIndex = -1;
        cell.tabIndex = 0;
        cell.focus();
      }
    },
    update() {
      if (fitted < 0) fitHead();
      const count = drawn.last - drawn.first;
      if (!measured && count > 0 && body.offsetHeight > 0) {
        measured = true;
        rowHeight = body.offsetHeight / count;
        sizeSpacers();
      }
      const next = rowWindow(drawn, rows.length, at(scroll.scrollTop, scroll.clientHeight));
      if (next !== drawn) {
        redraw(next);
      }
    },
    headChanged() {
      // The statistics of the columns draw their row of the header anew.
      for (const row of head.rows) widths.apply(row);
      counted();
      redraw(drawn);
      fitHead();
    },
  };
}

/**
 * The bar above a grid: one group of icon buttons, evenly spaced: the toggle of the statistics of the columns first,
 * where it is found at any width, then Copy as Markdown and Export as File; then the search box and the status line.
 * The other copies are in the context menu of the cells.
 */
function gridToolbar(
  toggle: HTMLElement | undefined,
  copyMarkdown: () => void,
  chooseExport: () => void,
  status: HTMLElement,
  search: HTMLElement,
): HTMLElement {
  return toolbar(
    [
      [
        ...(toggle ? [toggle] : []),
        toolIconButton(
          COPY_ICON,
          'Copy as Markdown',
          'copy the marked cells, or else the rows shown, as a Markdown table',
          copyMarkdown,
        ),
        toolIconButton(
          EXPORT_ICON,
          'Export as File',
          'save the rows shown as CSV, JSON or Markdown',
          chooseExport,
        ),
      ],
      [search],
    ],
    status,
  );
}

/** Shows the sort in the headers: an arrow, and `aria-sort` on the header of the sorted column. */
function markSort(
  headers: readonly HTMLElement[],
  marks: readonly (HTMLElement | undefined)[],
  sort: { readonly column: number; readonly direction: 'asc' | 'desc' } | undefined,
): void {
  headers.forEach((header, index) => {
    const direction = sort?.column === index ? sort.direction : undefined;
    marks[index]?.replaceChildren(direction === 'asc' ? '▲' : direction === 'desc' ? '▼' : '');
    if (direction) {
      header.setAttribute('aria-sort', direction === 'asc' ? 'ascending' : 'descending');
    } else {
      header.removeAttribute('aria-sort');
    }
  });
}

/**
 * The context of the context menu of the cells (`webview/context` in package.json): the copies instead of the menu of
 * the browser, and Copy Column Statistics while the header shows the statistics.
 */
function menuContext(body: HTMLElement, statistics: boolean): void {
  body.setAttribute(
    'data-vscode-context',
    JSON.stringify({
      webviewSection: 'grid',
      preventDefaultContextMenuItems: true,
      aantjeStatistics: statistics,
    }),
  );
}

/** The element whose text a pointer is on, when the grid cuts that text: a cell, a name, a type, a figure. */
function cutUnder(target: EventTarget | null): HTMLElement | undefined {
  const found = target instanceof Element ? target.closest('td, .cut') : null;
  return found && found.scrollWidth > found.clientWidth ? (found as HTMLElement) : undefined;
}

/** A text that the grid cuts with an ellipsis shows whole as a tooltip, once the pointer is on it. */
function tipCutTexts(scroll: HTMLElement): void {
  const tipped = new WeakSet<Element>();
  scroll.addEventListener('mouseover', (event) => {
    const cut = cutUnder(event.target);
    if (cut && !tipped.has(cut)) {
      tipped.add(cut);
      cut.title = clip(cut.textContent ?? '', TOOLTIP_CHARS);
    }
  });
}

/**
 * The text that a copy of the grid puts on the clipboard, from the rows shown and the marked cells: undefined for
 * nothing to copy, null for a NULL cell, which leaves the clipboard alone. A range copies as Copy Row copies a row
 * (`range`), or as a Markdown table with the names of its columns.
 */
function textToCopy(
  what: GridCopyScope,
  data: GridData,
  shown: Rows,
  range: CellRange,
  nulls: PageSettings['markdownNull'],
): string | null | undefined {
  const [row, at] = range.focus;
  const values = shown[row];
  const column = data.columns[at];
  const marked = () => rangeTable(data.columns, shown, rectOf(range));
  switch (what) {
    case 'all':
      return toTsv(data.columns, shown, true);
    case 'markdown':
      return toMarkdown(data.columns, shown, nulls);
    case 'range':
      return toTsv(marked().columns, marked().rows, false);
    case 'rangeMarkdown':
      return toMarkdown(marked().columns, marked().rows, nulls);
    case 'row':
      return values && toTsv(data.columns, [values], false);
    case 'cell': {
      if (!values || !column) {
        return undefined;
      }
      const value = values[at] ?? null;
      return value === null ? null : cellCopyText(value, column.kind);
    }
  }
}

/** Copy Cell and Copy as Markdown copy the marked cells while they are a range. */
const scopeOf = (what: MenuCopy, range: boolean): CopyScope =>
  range && what === 'cell' ? 'range' : range && what === 'markdown' ? 'rangeMarkdown' : what;

const clamp = (value: number, high: number): number => Math.min(Math.max(value, 0), high);

/**
 * The headers of the columns, each with its sort button and filter box (`marks` gets the sort marks), or plain in a
 * change grid (`kinds`). `filtered` follows a change of the filter boxes.
 */
function columnHeaders(
  data: GridData,
  kinds: readonly unknown[] | undefined,
  filters: string[],
  marks: HTMLElement[],
  handlers: { readonly sorted: (column: number) => void; readonly filtered: () => void },
): HTMLTableCellElement[] {
  return data.columns.map((column, index) => {
    if (kinds) {
      return plainHeader(column);
    }
    const mark = sortMark();
    marks[index] = mark;
    return sortableHeader(column, mark, filters[index] ?? '', {
      onSort: () => handlers.sorted(index),
      onFilter: (text) => {
        filters[index] = text;
        handlers.filtered();
      },
    });
  });
}

/**
 * A click on a value of the statistics: the filter goes into `filters` and into the box of its column, and `apply`
 * filters the rows at once.
 */
const filterByValue =
  (filters: string[], headers: readonly HTMLTableCellElement[], apply: () => void) =>
  (column: number, text: string): void => {
    filters[column] = text;
    setFilterBox(headers[column], text);
    apply();
  };

export function gridView(host: HostPort, data: GridData, options: GridOptions): ResultTab {
  // The page is not kept alive while its tab is hidden: sort, filters and search survive in the webview state.
  const view = restoreView(options.persist ? host.getState() : undefined, data);
  // A change grid keeps the order of the changes (an update is two rows), so it has no sorting or filters; the search
  // keeps both rows of an update.
  const kinds = rowKindsOf(data);
  let sort = view.sort;
  let shown: Rows = [];
  // The indexes in the data of the rows shown, where the search hides rows of a change grid.
  let origins: ShownRows['origins'];
  let found: Found = { key: '', test: undefined };
  let range: CellRange = { anchor: [0, 0], focus: [0, 0] };
  let filterTimer: ReturnType<typeof setTimeout> | undefined;
  let noticeTimer: ReturnType<typeof setTimeout> | undefined;
  const filters = [...view.filters];
  const status = statusLine();
  const marks: HTMLElement[] = [];
  const later = (): void => {
    clearTimeout(filterTimer);
    filterTimer = setTimeout(refresh, FILTER_DELAY_MS);
  };
  const headers = columnHeaders(data, kinds, filters, marks, {
    sorted: (column) => {
      sort = nextSort(sort, column);
      refresh();
    },
    filtered: later,
  });
  const box = searchBox(view.search ?? { text: '', regex: false }, (typed) => (typed ? later() : refresh()));
  // The statistics of the columns, in the header; a change grid has them over its rows (#161).
  const ask = options.summarize;
  const statistics = ask
    ? columnStatistics(host, {
        columns: data.columns,
        ask,
        changed: () => statisticsChanged(),
        ...(options.cut === undefined ? {} : { cut: options.cut }),
        // A change grid has no filters, so its values set none.
        ...(kinds ? { marks: true } : { filter: filterByValue(filters, headers, refresh) }),
      })
    : undefined;
  const windowed = windowedRows(
    data,
    headers,
    () => range.focus,
    statistics ? [statistics.row] : [],
    () => (statistics?.showing() ? 2 : 1),
    {
      paint: (cells, row) => paintRange(cells, row, markedRect(range)),
      row: (index) => ({ origin: origins?.[index] ?? index, hits: found.test?.hits }),
    },
  );

  function refresh(): void {
    const now = box.found();
    const next = shownRows(data, kinds, { filters, sort, test: now.test });
    const changed = next.rows.length !== shown.length || next.rows.some((row, index) => row !== shown[index]);
    const searched = now.key !== found.key;
    shown = next.rows;
    origins = next.origins;
    found = now;
    // The marked cells were cells of other rows: only the focused cell stays.
    if (changed) range = collapsed(range, shown.length);
    if (changed || searched) {
      windowed.show(shown);
    }
    if (options.persist) {
      host.setState({ ...stateOf(host), ...saveView(data, { sort, filters, ...box.kept() }) });
    }
    showStatus();
    markSort(headers, marks, sort);
  }

  function statisticsChanged(): void {
    windowed.headChanged();
    menuContext(windowed.body, statistics?.showing() === true);
  }

  /** The row count, or the figures of the marked cells while they are a range. */
  function showStatus(): void {
    const rect = markedRect(range);
    const text = rect ? figuresText(rangeFigures(data.columns, shown, rect)) : statusText(data, shown.length);
    if (status.textContent !== text) status.textContent = text;
  }

  /** Focuses a cell; `extend` keeps where the range started, so that the cells up to this one are marked. */
  function focusCell(row: number, column: number, extend = false): void {
    if (shown.length === 0 || data.columns.length === 0) {
      return;
    }
    windowed.cellAt(...range.focus)?.setAttribute('tabindex', '-1');
    const focus: Cell = [clamp(row, shown.length - 1), clamp(column, data.columns.length - 1)];
    const before = markedRect(range);
    range = { anchor: extend ? range.anchor : focus, focus };
    windowed.focusSelected();
    // One cell to another marks nothing.
    if (before || markedRect(range)) windowed.repaint();
    showStatus();
  }

  /** Replaces the row count in the status line for a moment. */
  function notice(message: string): void {
    status.textContent = message;
    clearTimeout(noticeTimer);
    noticeTimer = setTimeout(showStatus, NOTICE_MS);
  }

  function copy(what: MenuCopy): void {
    const scope = scopeOf(what, markedRect(range) !== undefined);
    const text =
      scope === 'statistics'
        ? statistics?.markdown()
        : scope === 'text'
          ? undefined
          : textToCopy(scope, data, shown, range, host.settings().markdownNull);
    if (text === null) {
      notice(NULL_NOT_COPIED);
    } else if (text !== undefined) {
      host.post({ type: 'copy', text, what: scope });
    }
  }

  listenToCells(windowed, {
    columns: data.columns.length,
    select: ([row, column], extend) => focusCell(row, column, extend),
    move: (rows, columns, extend) => focusCell(range.focus[0] + rows, range.focus[1] + columns, extend),
    inRange: ([row, column]) => holds(markedRect(range), row, column),
    copy: () => copy('cell'),
    find: box.focus,
  });
  windowed.scroll.addEventListener('scroll', windowed.update, { passive: true });
  tipCutTexts(windowed.scroll);

  if (options.set !== undefined) {
    // The context menu names the result set, so that its commands come back to this grid.
    windowed.table.setAttribute('data-vscode-context', JSON.stringify({ aantjeSet: options.set }));
  }
  const bar = gridToolbar(
    statistics?.toggle,
    () => copy('markdown'),
    () => host.post({ type: 'chooseExport', ...(options.set === undefined ? {} : { set: options.set }) }),
    status,
    box.element,
  );
  refresh();
  menuContext(windowed.body, false);
  return {
    elements: [
      bar,
      ...(statistics
        ? [statistics.line]
        : options.cut === undefined
          ? []
          : [el('div', 'banner', cutNotice(options.cut))]),
      ...(data.summary ? [el('div', 'summary', data.summary)] : []),
      windowed.scroll,
    ],
    placed: () => {
      windowed.update();
      statistics?.placed();
    },
    grid: {
      summary: (state) => statistics?.receive(state),
      copy,
      exportAs: (format) => exportRows(host, format, data, shown, options),
    },
  };
}

/** The webview state as an object: the preview keeps its sort and filters there. */
function stateOf(host: HostPort): Record<string, unknown> {
  const state = host.getState();
  return typeof state === 'object' && state !== null && !Array.isArray(state)
    ? { ...(state as Record<string, unknown>) }
    : {};
}

/**
 * Export as File of the rows shown: the page writes CSV, JSON and Markdown; for Excel and HTML it names the rows by their
 * places in `data.rows`, in the order shown, and the extension writes them from its own copy (#504).
 */
function exportRows(
  host: HostPort,
  format: RowsFormat,
  data: GridData,
  shown: Rows,
  options: GridOptions,
): void {
  if (format === 'xlsx' || format === 'html') {
    const places = new Map(data.rows.map((row, index) => [row, index]));
    const rows = shown.map((row) => places.get(row) ?? -1).filter((index) => index >= 0);
    host.post({
      type: 'exportRows',
      format,
      rows,
      ...(options.set === undefined ? {} : { set: options.set }),
    });
  } else {
    saveAs(host, format, rowsAs(format, data, shown, host), options.fileStem);
  }
}

/** The rows shown as the text of a file. */
function rowsAs(
  format: Exclude<RowsFormat, 'xlsx' | 'html'>,
  data: GridData,
  shown: Rows,
  host: HostPort,
): string {
  if (format === 'csv') return toCsv(data.columns, shown);
  return format === 'json'
    ? toJson(data.columns, shown)
    : toMarkdown(data.columns, shown, host.settings().markdownNull);
}
