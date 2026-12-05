import { tableOf } from './model';
import type { ColumnHit, SearchData, SearchTable } from './model';
import type { SearchAction } from './protocol';

/** What a page request asks for, checked against the data the extension sent. */
export type SearchPlan =
  | { readonly action: 'open'; readonly hit: ColumnHit; readonly table: SearchTable }
  | { readonly action: 'revealTable'; readonly table: SearchTable }
  | { readonly action: 'cancel' };

/** The plan of a request: a column with hits or a table that the page was sent, Cancel while it runs; else undefined. */
export function planSearchAction(data: SearchData, message: SearchAction): SearchPlan | undefined {
  switch (message.action) {
    case 'open': {
      const hit = message.hit === undefined ? undefined : data.hits[message.hit];
      const table = hit && tableOf(data, hit.tableId);
      return hit && table ? { action: 'open', hit, table } : undefined;
    }
    case 'revealTable': {
      const table = message.table === undefined ? undefined : tableOf(data, message.table);
      return table ? { action: 'revealTable', table } : undefined;
    }
    case 'cancel':
      return data.status === 'running' ? { action: 'cancel' } : undefined;
  }
}
