/// <reference lib="dom" />
// Browser side of Search Data: the progress of the search with Cancel, the columns with hits a page at a time with a
// filter box, each with Open and Show in Tree, and the tables that were not searched. DOM only; texts come from model.ts.
import { iconButton as actionIcon } from '../dependencies/icons';
import { isCount, isShape, isString } from '../guards';
import { actionButton, dataTable, empty, note, pageHeader, tableRow } from '../shell/blocks';
import { el } from '../shell/dom';
import { count, tableLabel } from '../shell/model';
import { pagedTable } from '../shell/paged-table';
import type { PagedColumn, PagedRow, PagedView } from '../shell/paged-table';
import { reportPage } from '../shell/report-page';
import { iconButton } from '../shell/svg-icon';
import type { Shape } from '../shell/svg-icon';
import {
  applySearchEvents,
  emptyText,
  progressText,
  searchHeading,
  subtitleText,
  tableName,
  tableOf,
  valuesText,
} from './model';
import type { ColumnHit, SearchData } from './model';
import { isSearchMessage, isWholeData } from './protocol';
import type { SearchMessage } from './protocol';

const HIT_COLUMNS: readonly PagedColumn[] = [
  { label: 'Table', className: 'name' },
  { label: '', className: 'icons', description: 'Actions' },
  { label: 'Column', className: 'name' },
  { label: 'Hits', className: 'number' },
  { label: 'Values found', className: 'values' },
];

// A sheet with a corner turned and lines of text: the SQL document that Open writes.
const OPEN_SHAPES: readonly Shape[] = [
  ['path', { d: 'M3.5 1.5h6l3 3v10h-9zM9.5 1.5v3h3M5.5 8.5h5M5.5 11.5h5' }],
];

type Post = (action: 'open' | 'revealTable' | 'cancel', fields?: Readonly<Record<string, number>>) => void;

/** The filter box and the page of the list, kept for a hidden panel and for each batch of outcomes. */
interface Saved {
  /** The search the view belongs to: the connection and when it started. */
  readonly identity: string;
  readonly text: string;
  readonly page: number;
}

const isSaved = isShape({ identity: isString, text: isString, page: isCount }) as (
  value: unknown,
) => value is Saved;

const identityOf = (data: SearchData): string => `${data.connection}\n${data.startedAt}`;

/** Open and Show in Tree of a column with hits. */
function icons(data: SearchData, hit: ColumnHit, index: number, post: Post): HTMLElement {
  const where = `${tableName(data, hit.tableId)}.${hit.column}`;
  const group = el('span');
  group.append(
    iconButton(OPEN_SHAPES, 'Open', `Open the rows of ${where} in a SQL document`, () =>
      post('open', { hit: index }),
    ),
    actionIcon('tree', 'Show in Tree', `Show in Tree: ${tableName(data, hit.tableId)}`, () =>
      post('revealTable', { table: hit.tableId }),
    ),
  );
  return group;
}

function rowOf(data: SearchData, hit: ColumnHit, index: number, post: Post): PagedRow<number> {
  return {
    key: index,
    label: tableName(data, hit.tableId),
    cells: [icons(data, hit, index, post), hit.column, count(hit.hits), valuesText(hit)],
    search: [hit.column, ...hit.values].join('\n'),
  };
}

/** The tables that were not searched, each with Show in Tree. */
function missedList(data: SearchData, post: Post): HTMLElement[] {
  if (data.notSearched.length === 0) return [];
  const rows = data.notSearched.map((entry) => {
    const table = tableOf(data, entry.tableId);
    const show = el('td', 'icons');
    if (table) {
      show.append(
        actionIcon('tree', 'Show in Tree', `Show in Tree: ${tableLabel(table)}`, () =>
          post('revealTable', { table: entry.tableId }),
        ),
      );
    }
    return tableRow([tableName(data, entry.tableId), show, entry.message]);
  });
  return [el('h2', undefined, 'Not searched'), dataTable(['Table', '', 'Why'], rows)];
}

/** The search box that has the focus in `region`, in a real page; a rebuilt list gives it back. */
function typingIn(
  region: HTMLElement,
): { readonly start: number | null; readonly end: number | null } | undefined {
  const active = document.activeElement as HTMLInputElement | null | undefined;
  return active?.type === 'search' && region.contains(active)
    ? { start: active.selectionStart, end: active.selectionEnd }
    : undefined;
}

export const searchPage = reportPage<SearchMessage['data']>('searchData', isSearchMessage, ({ context }) => {
  let data: SearchData | undefined;
  let view: PagedView = { text: '', page: 0 };
  const regions = { header: el('div'), status: el('div'), hits: el('section'), missed: el('section') };

  const post: Post = (action, fields = {}) => context.post({ type: 'action', action, ...fields });

  const save = (current: SearchData): void => context.state.set({ identity: identityOf(current), ...view });

  function header(current: SearchData): void {
    const cancel = actionButton(
      'Cancel',
      () => {
        cancel.disabled = true;
        post('cancel');
      },
      'Stop the search; what it found so far stays',
    );
    const top = pageHeader(context, {
      title: searchHeading(current.scope),
      subtitle: subtitleText(current),
      refresh: 'Search again with the same text and options, at the snapshot the tree shows',
      actions: current.status === 'running' ? [cancel] : [],
    });
    regions.header.replaceChildren(top.element);
    top.settle();
  }

  function status(current: SearchData): void {
    const line = el('p', `progress ${current.status}`, progressText(current));
    line.setAttribute('role', 'status');
    regions.status.replaceChildren(
      line,
      ...(current.message === undefined ? [] : [note(current.message, 'warning')]),
    );
  }

  function hits(current: SearchData): void {
    const typing = typingIn(regions.hits);
    if (current.hits.length === 0) {
      regions.hits.replaceChildren(empty(emptyText(current)));
      return;
    }
    const table = pagedTable<number>({
      columns: HIT_COLUMNS,
      rows: current.hits.map((hit, index) => rowOf(current, hit, index, post)),
      noun: ['column', 'columns'],
      noMatch: 'No column matches the filter.',
      text: view.text,
      page: view.page,
      onChange: (next) => {
        view = next;
        save(current);
      },
    });
    regions.hits.replaceChildren(table.controls, table.table);
    if (typing) {
      const box = regions.hits.querySelector<HTMLInputElement>('input[type="search"]');
      box?.focus();
      box?.setSelectionRange(typing.start, typing.end);
    }
  }

  function missed(current: SearchData): void {
    regions.missed.replaceChildren(...missedList(current, post));
  }

  function renderAll(current: SearchData): void {
    const main = el('main');
    main.append(regions.status, regions.hits, regions.missed);
    context.app.replaceChildren(regions.header, main);
    header(current);
    status(current);
    hits(current);
    missed(current);
  }

  return {
    show(message) {
      if (!isWholeData(message)) {
        if (!data) return;
        const before = data;
        data = applySearchEvents(data, message.events);
        if (data.status !== before.status) header(data);
        status(data);
        if (data.hits.length !== before.hits.length || data.status !== before.status) hits(data);
        if (data.notSearched.length !== before.notSearched.length) missed(data);
        return;
      }
      const saved = context.state.get();
      view =
        isSaved(saved) && saved.identity === identityOf(message)
          ? { text: saved.text, page: saved.page }
          : { text: '', page: 0 };
      data = message;
      renderAll(message);
      save(message);
    },
    // Nothing on the page depends on the theme beyond the stylesheet.
    redraw: () => undefined,
  };
});
