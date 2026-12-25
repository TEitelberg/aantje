import { DASHBOARD_CSS } from '../catalog-dashboard/style';
import type { ReportKind } from '../shell/panels';
import { databaseDashboardMarkdown } from './markdown';
import type { DatabaseDashboardData } from './model';
import { isDatabaseDashboardAction } from './protocol';
import type { DatabaseDashboardAction } from './protocol';

/** The Database Dashboard kind: Refresh, Open as Markdown, the segments of a table and the CHECKPOINT script. */
export const databaseDashboardKind: ReportKind<DatabaseDashboardData, DatabaseDashboardAction, never> = {
  viewType: 'aantje.databaseDashboard',
  css: DASHBOARD_CSS,
  message: (data) => ({ type: 'databaseDashboard', data }),
  isAction: isDatabaseDashboardAction,
  toMarkdown: (data) => databaseDashboardMarkdown(data),
};
