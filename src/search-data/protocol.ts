import {
  isArrayOf,
  isBoolean,
  isCount,
  isObject,
  isOneOf,
  isOptional,
  isShape,
  isString,
  own,
} from '../guards';
import type { Test } from '../guards';
import { actionGuard } from '../shell/protocol';
import type { ActionMessage } from '../shell/protocol';
import { isReportScope } from '../shell/scope';
import { COLUMN_KINDS } from './model';
import type { SearchData, SearchEvent } from './model';

/** The whole state, or a batch of the outcomes of tables and the end of the search. */
export type SearchMessage = {
  readonly type: 'searchData';
  readonly data: SearchData | { readonly events: readonly SearchEvent[] };
};

const isKind = isOneOf(...COLUMN_KINDS);

const isFound: Test = isShape({
  column: isString,
  kind: isKind,
  hits: isCount,
  values: isArrayOf(isString),
});

const isTable: Test = isShape({
  id: isCount,
  schemaId: isCount,
  schema: isString,
  name: isString,
  sizeBytes: isCount,
});

const isScope: Test = (value) =>
  isReportScope(value) ||
  isShape({ kind: isOneOf('table'), id: isCount, schemaId: isCount, schema: isString, name: isString })(
    value,
  );

const isOptions: Test = isShape({
  text: isString,
  match: isOneOf('contains', 'whole', 'regex'),
  caseSensitive: isBoolean,
  kinds: isArrayOf(isKind),
});

const isNotSearched = isShape({ tableId: isCount, reason: isOneOf('timeout', 'failed'), message: isString });

const isOutcome: Test = (value) => {
  if (!isObject(value)) return false;
  switch (own(value, 'kind')) {
    case 'searched':
      return isArrayOf(isFound)(own(value, 'hits'));
    case 'skipped':
      return true;
    case 'notSearched':
      return isShape({ reason: isOneOf('timeout', 'failed'), message: isString })(value);
    default:
      return false;
  }
};

const isEvent: Test = (value) =>
  isShape({ type: isOneOf('table'), tableId: isCount, outcome: isOutcome })(value) ||
  isShape({
    type: isOneOf('end'),
    status: isOneOf('done', 'cancelled', 'failed'),
    message: isOptional(isString),
  })(value);

const isData: Test = isShape({
  connection: isString,
  scope: isScope,
  snapshot: isCount,
  pinned: isBoolean,
  options: isOptions,
  startedAt: isString,
  tables: isArrayOf(isTable),
  status: isOneOf('running', 'done', 'cancelled', 'failed'),
  searched: isCount,
  skipped: isCount,
  hits: isArrayOf((value) => isFound(value) && isShape({ tableId: isCount })(value)),
  notSearched: isArrayOf(isNotSearched),
  message: isOptional(isString),
});

/** The page checks what it is sent as the extension checks what comes out of the page. */
export function isSearchMessage(value: unknown): value is SearchMessage {
  if (!isObject(value) || own(value, 'type') !== 'searchData') return false;
  const data = own(value, 'data');
  return (
    isData(data) ||
    (isObject(data) && Object.keys(data).length === 1 && isArrayOf(isEvent)(own(data, 'events')))
  );
}

/** Whether a message is the whole state and not a batch of events. */
export const isWholeData = (data: SearchMessage['data']): data is SearchData => !('events' in data);

export type SearchAction = ActionMessage & {
  readonly action: 'open' | 'revealTable' | 'cancel';
  /** The index of a column with hits that the page was sent. */
  readonly hit?: number;
  /** The id of a table that the page was sent. */
  readonly table?: number;
};

/** A known action with exactly its fields; `planSearchAction` checks the numbers against the data. */
export const isSearchAction: (value: unknown) => value is SearchAction = actionGuard({
  open: { hit: isCount },
  revealTable: { table: isCount },
  cancel: {},
});
