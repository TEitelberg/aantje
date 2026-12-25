import * as vscode from 'vscode';
import { shownSnapshot } from '../actions';
import { guarded, showConnectFirst } from '../command.vscode';
import type { Register } from '../command.vscode';
import type { DataAccessFactory } from '../data/resolve';
import { wholeNumberOf } from '../data/settings';
import { connectionClosed, pickerLabel } from '../messages';
import { markStaleOnRefresh, reportPanels } from '../shell/host.vscode';
import type { ReportHostEnv } from '../shell/host.vscode';
import { tableLabel } from '../shell/model';
import { revealEntry } from '../shell/table-actions.vscode';
import type { TableActionEnv } from '../shell/table-actions.vscode';
import type { NodeRef } from '../tree/refs';
import { planSearchAction } from './actions';
import type { SearchPlan } from './actions';
import { askSearch } from './ask.vscode';
import { createSearchController } from './controller';
import type { SearchController, SearchTarget } from './controller';
import { searchKind } from './kind';
import { costText, sizeOf } from './model';
import type { SearchData, SearchOptions, SearchScope, SearchTable } from './model';
import { scopeTables } from './read';
import { searchTables } from './run';
import { openStatement } from './sql';

const COMMAND = 'aantje.searchData';
const GOAL = 'search its data';
const GB = 1024 ** 3;
/** The default of `aantje.searchData.confirmAboveGb`; keep it in step with package.json. */
const CONFIRM_ABOVE_GB = 10;

interface SearchDataEnv extends ReportHostEnv, Pick<TableActionEnv, 'view' | 'openSql'> {
  readonly dataAccess: DataAccessFactory;
  readonly register: Register;
}

/** What a node searches: the lake of a connection, a schema (also from its Tables folder) or a table. */
function scopeOf(ref: NodeRef): SearchScope | undefined {
  if (ref.kind === 'connection') return { kind: 'lake' };
  if (ref.kind === 'schema' || (ref.kind === 'folder' && ref.folder === 'tables')) {
    return { kind: 'schema', id: ref.schema.id, name: ref.schema.name };
  }
  return ref.kind === 'table'
    ? {
        kind: 'table',
        id: ref.table.id,
        schemaId: ref.schema.id,
        schema: ref.schema.name,
        name: ref.table.name,
      }
    : undefined;
}

/** The scope in the titles of the questions. */
function whereOf(scope: SearchScope, connection: string): string {
  switch (scope.kind) {
    case 'lake':
      return `"${pickerLabel(connection)}"`;
    case 'schema':
      return `schema "${pickerLabel(scope.name)}"`;
    case 'table':
      return `"${pickerLabel(tableLabel(scope))}"`;
  }
}

/** The setting `aantje.searchData.confirmAboveGb`: a whole number of GB, 0 asks before every search with data. */
function confirmAboveGb(): number {
  return wholeNumberOf(
    vscode.workspace.getConfiguration('aantje').get<unknown>('searchData.confirmAboveGb'),
    {
      min: 0,
      max: 1_000_000,
      fallback: CONFIRM_ABOVE_GB,
    },
  );
}

/** Above the limit of the setting, asks whether to read that much; true to search. */
async function costAccepted(tables: readonly SearchTable[], where: string): Promise<boolean> {
  const limit = confirmAboveGb();
  if (sizeOf(tables) <= limit * GB) return true;
  const search = 'Search';
  const answer = await vscode.window.showWarningMessage(
    `Search Data in ${where} reads the chosen columns of every data file of ${costText(tables)}. That takes time and, on a cloud storage, causes egress. Search anyway?`,
    {
      modal: true,
      detail: `aantje asks above ${limit} GB (aantje.searchData.confirmAboveGb). Each table is searched within aantje.queryTimeoutSeconds.`,
    },
    search,
  );
  return answer === search;
}

/** Carries out a request of a page against the panel's search. */
async function perform(
  env: Pick<SearchDataEnv, 'tree' | 'view' | 'openSql'>,
  controller: SearchController,
  key: string,
  plan: SearchPlan,
  data: SearchData,
): Promise<void> {
  const connectionId = controller.searchOf(key)?.target.connectionId;
  if (connectionId === undefined) return;
  switch (plan.action) {
    case 'open': {
      const column = { name: plan.hit.column, kind: plan.hit.kind };
      await env.openSql(
        connectionId,
        openStatement(plan.table, column, data.options, data.pinned ? data.snapshot : undefined),
      );
      return;
    }
    case 'revealTable': {
      const { id, name, schemaId, schema } = plan.table;
      const entry = { kind: 'table' as const, id, name, schemaId, schemaName: schema };
      await revealEntry(env, connectionId, entry, tableLabel(plan.table));
      return;
    }
    case 'cancel':
      controller.cancel(key);
  }
}

/** Search Data on a connection, a schema, its Tables folder and a table, and the panel of each scope. */
export function registerSearchData(env: SearchDataEnv): vscode.Disposable[] {
  const { store, tree, logger } = env;

  const search = async (
    target: SearchTarget,
    options: SearchOptions,
    tables: readonly SearchTable[],
    onTable: Parameters<typeof searchTables>[1],
    signal: AbortSignal,
  ): Promise<void> => {
    const profile = store.get(target.connectionId);
    if (!profile) throw connectionClosed(GOAL, target.connectionName);
    const access = await env.dataAccess(profile, target.snapshot);
    await searchTables({ access, tables, options }, onTable, signal);
  };

  const panels = reportPanels(env, searchKind, {
    onAction: (message, data, key) => {
      const plan = planSearchAction(data, message);
      if (!plan) {
        logger.warn('Search Data asked for an action that its data does not offer; it was ignored.');
        return;
      }
      void guarded(logger, COMMAND, () => perform(env, controller, key, plan, data));
    },
    onRefresh: (key) => {
      const asked = controller.searchOf(key);
      if (asked)
        void guarded(logger, COMMAND, () =>
          begin(asked.target.connectionId, asked.target.scope, asked.options),
        );
    },
    onClose: (key) => controller.close(key),
  });
  const controller = createSearchController({ panels, logger, search });

  /** Asks (unless a Refresh repeats `options`), reads the tables of the scope, asks about their size, then searches. */
  async function begin(connectionId: string, scope: SearchScope, repeated?: SearchOptions): Promise<void> {
    const profile = store.get(connectionId);
    const reader = tree.reader(connectionId);
    const state = tree.state(connectionId);
    const snapshot = shownSnapshot(state);
    if (!profile || !reader || snapshot === undefined) {
      showConnectFirst(GOAL);
      return;
    }
    const where = whereOf(scope, profile.name);
    const tables = await scopeTables(reader, snapshot, scope);
    if (tables.length === 0) {
      void vscode.window.showInformationMessage(
        `There is no table in ${where}${state.plain ? '' : ` at snapshot @${snapshot}`}.`,
      );
      return;
    }
    const plain = state.plain !== undefined;
    const options = repeated ?? (await askSearch(`${where}: ${costText(tables, plain)}`));
    // The tables of a DuckDB database have no data files on a storage to count.
    if (!options || (!plain && !(await costAccepted(tables, where)))) return;
    const pinned = state.snapshot !== 'latest';
    controller.start(
      {
        connectionId,
        connectionName: profile.name,
        scope,
        snapshot,
        pinned,
        ...(plain ? { plain: true } : {}),
      },
      options,
      tables,
    );
    env.active.select(connectionId);
  }

  const stale = markStaleOnRefresh(tree, panels, (connectionId) => controller.keysOf(connectionId));

  return [
    { dispose: () => controller.dispose() },
    { dispose: () => panels.dispose() },
    stale,
    env.register(COMMAND, async (node) => {
      const scope = node && scopeOf(node.ref);
      if (node && scope) await begin(node.ref.connectionId, scope);
    }),
  ];
}
