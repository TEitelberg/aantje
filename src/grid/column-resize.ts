/// <reference lib="dom" />
// The columns of a grid that the user resizes (#158): a handle at the right edge of the header of each data column,
// and dragging it sets the width of the column in every row, the rows of the header included. A width lives as long as
// the grid: the next run starts with the width of the stylesheet again (owner, 2026-11-20). The rows are drawn while
// the grid scrolls, so a row that is drawn gets the widths again.
import { el } from '../shell/dom';

/** The narrowest and the widest a column can be dragged. */
export const MIN_COLUMN_PX = 40;
export const MAX_COLUMN_PX = 2000;

/** A width in whole pixels between the limits. */
export const columnWidth = (px: number): number =>
  Math.round(Math.min(MAX_COLUMN_PX, Math.max(MIN_COLUMN_PX, px)));

export interface ColumnWidths {
  /** Gives the cells of a row the widths set so far. */
  apply(row: HTMLTableRowElement): void;
}

/** The width of a cell, also against the fixed width of the stylesheet. */
function setWidth(cell: HTMLTableCellElement, px: number): void {
  const width = `${px}px`;
  cell.style.width = width;
  cell.style.minWidth = width;
  cell.style.maxWidth = width;
}

/**
 * Adds the handles to the headers of the data columns. `lead` cells come before the first data cell of a row (the row
 * number, the mark of a change grid); `rows` are the rows on the page now, header and body.
 */
export function resizableColumns(
  headers: readonly HTMLElement[],
  lead: number,
  rows: () => Iterable<HTMLTableRowElement>,
): ColumnWidths {
  const widths = new Map<number, number>();
  const sized = (row: HTMLTableRowElement, column: number, px: number): void => {
    const cell = row.cells[column + lead];
    if (cell) setWidth(cell, px);
  };

  headers.forEach((header, column) => {
    const grip = el('span', 'grip');
    grip.setAttribute('aria-hidden', 'true');
    // The handle is no part of the header's button: a click on it neither sorts nor selects.
    grip.addEventListener('click', (event) => event.stopPropagation());
    grip.addEventListener('pointerdown', (event) => {
      if (event.button !== 0) return;
      event.preventDefault();
      event.stopPropagation();
      const start = event.clientX;
      const from = header.getBoundingClientRect().width;
      try {
        // The moves reach the handle also when the pointer leaves it.
        grip.setPointerCapture?.(event.pointerId);
      } catch {
        // A pointer that is gone already: the drag follows the moves over the handle only.
      }
      header.classList.toggle('resizing', true);
      const move = (next: PointerEvent): void => {
        const px = columnWidth(from + next.clientX - start);
        widths.set(column, px);
        for (const row of rows()) sized(row, column, px);
      };
      const end = (): void => {
        header.classList.toggle('resizing', false);
        grip.removeEventListener('pointermove', move);
        grip.removeEventListener('pointerup', end);
        grip.removeEventListener('pointercancel', end);
      };
      grip.addEventListener('pointermove', move);
      grip.addEventListener('pointerup', end);
      grip.addEventListener('pointercancel', end);
    });
    header.append(grip);
  });

  return {
    apply(row) {
      for (const [column, px] of widths) sized(row, column, px);
    },
  };
}
