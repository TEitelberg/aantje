/// <reference lib="dom" />
// How the cells of a grid are selected (#503): a click selects one cell; Shift+click, Shift with the arrow keys and
// dragging with the mouse mark a range, and dragging beyond the edge scrolls (only the drawn rows are in the page).
// The keys of the cells: moving, Ctrl+C, Ctrl+F. The range itself is cell-range.ts.
import { holds } from './cell-range';
import type { Cell, Rect } from './cell-range';

/** The part of the page where the rows of a grid show, below its sticky header, in the coordinates of the pointer. */
export interface Area {
  readonly left: number;
  readonly top: number;
  readonly right: number;
  readonly bottom: number;
}

/** What the cells of a grid are drawn in. */
export interface CellsView {
  readonly body: HTMLTableSectionElement;
  readonly scroll: HTMLElement;
  /** The cell of the shown rows that an element of the body is in. */
  readonly cellOf: (target: EventTarget | null) => Cell | undefined;
  readonly area: () => Area;
  /** Draws the rows at the scroll position. */
  readonly update: () => void;
}

export interface CellHandlers {
  readonly columns: number;
  /** Selects a cell; `extend` keeps where the range started and marks up to the cell. */
  readonly select: (cell: Cell, extend: boolean) => void;
  /** Moves the focused cell by rows and columns, marking the cells on the way with `extend`. */
  readonly move: (rows: number, columns: number, extend: boolean) => void;
  /** Whether the cell is in a range of several cells, which a right-click keeps. */
  readonly inRange: (cell: Cell) => boolean;
  readonly copy: () => void;
  /** Ctrl+F: the focus goes to the search box. */
  readonly find: () => void;
}

// How often a drag beyond the edge scrolls, and how far a step goes: further the further the pointer is out.
const SCROLL_TICK_MS = 40;
const MIN_STEP_PX = 4;
const MAX_STEP_PX = 60;

/** Marks the cells of a drawn row (`cells` are its data cells) that a range of several cells holds. */
export function paintRange(
  cells: readonly HTMLTableCellElement[],
  row: number,
  rect: Rect | undefined,
): void {
  cells.forEach((cell, column) => cell.classList.toggle('in-range', holds(rect, row, column)));
}

/** How far a drag scrolls in one step while the pointer is beyond an edge of `area`: none while it is inside. */
export function edgeStep(pointer: { readonly x: number; readonly y: number }, area: Area): [number, number] {
  const step = (distance: number): number =>
    Math.min(MAX_STEP_PX, Math.max(MIN_STEP_PX, Math.round(distance)));
  const along = (at: number, low: number, high: number): number =>
    at < low ? -step(low - at) : at > high ? step(at - high) : 0;
  return [along(pointer.x, area.left, area.right), along(pointer.y, area.top, area.bottom)];
}

const clamp = (value: number, low: number, high: number): number => Math.min(Math.max(value, low), high);

/** The element at the pointer, moved into the area: the cell at the edge while the pointer is beyond it. */
function elementAt(x: number, y: number, area: Area): Element | null {
  return typeof document.elementFromPoint === 'function'
    ? document.elementFromPoint(clamp(x, area.left, area.right), clamp(y, area.top, area.bottom))
    : null;
}

/**
 * Dragging from a cell marks the cells up to the one under the pointer. The drag starts once the pointer reaches
 * another cell, so that dragging inside a cell still selects its text; from then on the moves reach the grid also
 * beyond its edge, where it scrolls step by step.
 */
function dragRanges(view: CellsView, extend: (cell: Cell) => void): void {
  const { body, scroll } = view;
  // `last` is the cell that the range reaches: a move inside it changes nothing.
  let drag: { last: Cell; pointer: number; moving: boolean; x: number; y: number } | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;

  const reach = (cell: Cell | undefined): void => {
    if (!drag || !cell || (cell[0] === drag.last[0] && cell[1] === drag.last[1])) return;
    drag.last = cell;
    extend(cell);
  };

  const stop = (): void => {
    clearTimeout(timer);
    timer = undefined;
    if (drag?.moving) scroll.classList.toggle('dragging', false);
    drag = undefined;
  };
  const begin = (pointer: number): void => {
    try {
      scroll.setPointerCapture?.(pointer);
    } catch {
      // A pointer that is gone already: the drag follows the moves over the grid only.
    }
    window.getSelection()?.removeAllRanges?.();
    scroll.classList.toggle('dragging', true);
  };
  const tick = (): void => {
    timer = undefined;
    if (!drag?.moving) return;
    const area = view.area();
    const [dx, dy] = edgeStep(drag, area);
    if (dx === 0 && dy === 0) return;
    scroll.scrollLeft += dx;
    scroll.scrollTop += dy;
    view.update();
    reach(view.cellOf(elementAt(drag.x, drag.y, area)));
    timer = setTimeout(tick, SCROLL_TICK_MS);
  };

  body.addEventListener('pointerdown', (event) => {
    const start = event.button === 0 ? view.cellOf(event.target) : undefined;
    drag = start && {
      last: start,
      pointer: event.pointerId,
      moving: false,
      x: event.clientX,
      y: event.clientY,
    };
  });
  scroll.addEventListener('pointermove', (event) => {
    if (!drag) return;
    if ((event.buttons & 1) === 0) {
      stop();
      return;
    }
    drag.x = event.clientX;
    drag.y = event.clientY;
    // While the grid holds the pointer, a move names the grid: the cell is the one at the pointer.
    const under = drag.moving ? elementAt(drag.x, drag.y, view.area()) : null;
    const cell = view.cellOf(under ?? event.target);
    if (!drag.moving) {
      if (!cell || (cell[0] === drag.last[0] && cell[1] === drag.last[1])) return;
      drag.moving = true;
      begin(drag.pointer);
    }
    reach(cell);
    if (timer === undefined) tick();
  });
  scroll.addEventListener('pointerup', stop);
  scroll.addEventListener('pointercancel', stop);
}

const ARROWS: Readonly<Record<string, readonly [number, number] | undefined>> = {
  ArrowUp: [-1, 0],
  ArrowDown: [1, 0],
  ArrowLeft: [0, -1],
  ArrowRight: [0, 1],
};

/** The move of a key: the arrow keys by one cell, Home and End to the first and the last column. */
function cursorMove(key: string, columns: number): readonly [number, number] | undefined {
  if (key === 'Home') return [0, -columns];
  return key === 'End' ? [0, columns] : ARROWS[key];
}

const withCommand = (event: KeyboardEvent, key: string): boolean =>
  (event.ctrlKey || event.metaKey) && event.key.toLowerCase() === key;

/** Ctrl+C or Cmd+C copies the selected cells, unless text is selected: then the browser copies that text. */
const copiesCell = (event: KeyboardEvent): boolean =>
  withCommand(event, 'c') && !window.getSelection()?.toString();

/** The clicks, keys and drags of the cells of a grid. */
export function listenToCells(view: CellsView, handlers: CellHandlers): void {
  const { body, scroll } = view;
  const pick = (target: EventTarget | null, extend: boolean): void => {
    const cell = view.cellOf(target);
    if (cell) handlers.select(cell, extend);
  };
  // A press selects the cell where a drag starts; the click after it changes nothing.
  body.addEventListener('pointerdown', (event) => {
    if (event.button === 0) pick(event.target, event.shiftKey);
  });
  body.addEventListener('click', (event) => pick(event.target, event.shiftKey));
  // Shift+click marks cells, not text.
  body.addEventListener('mousedown', (event) => {
    if (event.shiftKey) event.preventDefault();
  });
  // The context menu of VS Code then acts on this cell, or on the range that it is in; the event goes on to VS Code.
  body.addEventListener('contextmenu', (event) => {
    const cell = view.cellOf(event.target);
    if (cell && !handlers.inRange(cell)) handlers.select(cell, false);
  });
  body.addEventListener('keydown', (event) => {
    const move = cursorMove(event.key, handlers.columns);
    if (move) {
      event.preventDefault();
      handlers.move(move[0], move[1], event.shiftKey);
    } else if (copiesCell(event)) {
      event.preventDefault();
      handlers.copy();
    }
  });
  // Ctrl+F anywhere in the table: the search box of this grid, not a find of VS Code.
  scroll.addEventListener('keydown', (event) => {
    if (!withCommand(event, 'f')) return;
    event.preventDefault();
    event.stopPropagation();
    handlers.find();
  });
  dragRanges(view, (cell) => handlers.select(cell, true));
}
