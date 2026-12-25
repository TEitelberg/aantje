import { CHECKPOINT_SCRIPT, databaseFindings } from './model';
import type { DatabaseDashboardData } from './model';
import type { DatabaseDashboardAction } from './protocol';

/** What an action of the page does: read the segments of a table, or open the CHECKPOINT script. */
export type DatabaseDashboardPlan =
  | { readonly kind: 'storage'; readonly schema: string; readonly table: string }
  | { readonly kind: 'script'; readonly text: string };

/** The plan of an action, checked against the data that was sent; undefined when the data offers none. */
export function planDatabaseAction(
  data: DatabaseDashboardData,
  message: DatabaseDashboardAction,
): DatabaseDashboardPlan | undefined {
  if (message.action === 'checkpoint') {
    return databaseFindings(data).some((finding) => finding.checkpoint)
      ? { kind: 'script', text: CHECKPOINT_SCRIPT }
      : undefined;
  }
  const table = message.table === undefined ? undefined : data.figures.tables[message.table];
  return table && { kind: 'storage', schema: table.schema, table: table.name };
}
