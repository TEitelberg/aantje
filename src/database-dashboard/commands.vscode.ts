import type * as vscode from 'vscode';
import { openReport } from '../shell/host.vscode';
import type { ReportCommandEnv } from '../shell/report-port.vscode';
import { planDatabaseAction } from './actions';
import { databaseDashboardKind } from './kind';
import { DATABASE_DASHBOARD_HEADING } from './model';
import { readDatabaseDashboard } from './read';
import type { StoragePick } from './read';

const COMMAND = 'aantje.showDatabaseDashboard';

/**
 * Database Dashboard (#556): the file, the memory and the objects of a DuckDB database without DuckLake; one panel per
 * connection. A click on a table reads the dashboard again with the segments of that table.
 */
export function registerDatabaseDashboard(env: ReportCommandEnv): vscode.Disposable[] {
  const report = openReport(env, {
    command: COMMAND,
    kind: databaseDashboardKind,
    noun: 'database dashboard',
    goal: 'show its database dashboard',
    keyOf: (profile) => profile.id,
    open: (reader, profile, params: { readonly pick?: StoragePick }) => ({
      progress: `Reading the figures of "${profile.name}"...`,
      read: () => readDatabaseDashboard(reader, profile, params.pick),
      title: () => `${DATABASE_DASHBOARD_HEADING} · ${profile.name}`,
    }),
    planAction: planDatabaseAction,
    perform: async (plan, profile) => {
      if (plan.kind === 'script') {
        await env.actions.openSql(profile.id, plan.text);
        return;
      }
      await report.show(profile, { pick: { schema: plan.schema, table: plan.table } });
    },
  });
  return [
    { dispose: () => report.dispose() },
    report.command(env.register, (ref) => (ref.kind === 'connection' ? {} : undefined)),
  ];
}
