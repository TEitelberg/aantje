import {
  isArrayOf,
  isBoolean,
  isCount,
  isNullOr,
  isObject,
  isOptional,
  isShape,
  isString,
  own,
} from '../guards';
import { actionGuard } from '../shell/protocol';
import type { ActionMessage } from '../shell/protocol';
import type { DatabaseDashboardData } from './model';

type DatabaseDashboardMessage = { readonly type: 'databaseDashboard'; readonly data: DatabaseDashboardData };

const isTable = isShape({
  schema: isString,
  name: isString,
  rows: isCount,
  columns: isCount,
  indexes: isCount,
  primaryKey: isBoolean,
  comment: isNullOr(isString),
});

const isSegments = isShape({
  column: isString,
  type: isString,
  compression: isString,
  segments: isCount,
  rows: isCount,
  blocks: isCount,
  updated: isBoolean,
});

const isData = isShape({
  connection: isString,
  readAt: isString,
  file: isNullOr(isString),
  walBytes: isOptional(isCount),
  readOnly: isBoolean,
  figures: isShape({
    version: isString,
    blockSize: isCount,
    totalBlocks: isCount,
    usedBlocks: isCount,
    freeBlocks: isCount,
    memoryBytes: isCount,
    memoryLimit: isString,
    tables: isArrayOf(isTable),
    views: isCount,
    macros: isCount,
    indexes: isCount,
    constraints: isCount,
    sequences: isCount,
  }),
  storage: isOptional(isShape({ schema: isString, table: isString, segments: isArrayOf(isSegments) })),
});

/** Guard for the messages the extension sends to the page. */
export function isDatabaseDashboardMessage(value: unknown): value is DatabaseDashboardMessage {
  return isObject(value) && own(value, 'type') === 'databaseDashboard' && isData(own(value, 'data'));
}

export type DatabaseDashboardAction = ActionMessage & {
  readonly action: 'storage' | 'checkpoint';
  /** storage: the index of the table in `figures.tables`. */
  readonly table?: number;
};

/** A known action with exactly its fields; the plan checks the table against the data that was sent. */
export const isDatabaseDashboardAction: (value: unknown) => value is DatabaseDashboardAction = actionGuard({
  storage: { table: isCount },
  checkpoint: {},
});
