import type { ReportKind } from '../shell/panels';
import { searchMarkdown } from './markdown';
import type { SearchData } from './model';
import { isSearchAction } from './protocol';
import type { SearchAction } from './protocol';
import { SEARCH_CSS } from './style';

/** The Search Data kind: Refresh searches again, Open as Markdown, Cancel, and Open and Show in Tree on a column. */
export const searchKind: ReportKind<SearchData, SearchAction, never> = {
  viewType: 'aantje.searchData',
  css: SEARCH_CSS,
  message: (data) => ({ type: 'searchData', data }),
  isAction: isSearchAction,
  toMarkdown: (data) => searchMarkdown(data),
};
