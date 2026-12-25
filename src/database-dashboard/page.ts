/// <reference lib="dom" />
// Browser side of the Database Dashboard; DOM only, the figures come from model.ts.
import { isCount, isOptional, isShape, isString } from '../guards';
import { actionButton, cardGrid, dataTable, findingCard, note, pageHeader, tableRow } from '../shell/blocks';
import { el } from '../shell/dom';
import { formatUtc } from '../shell/model';
import { pagedTable } from '../shell/paged-table';
import type { PagedView } from '../shell/paged-table';
import { reportPage } from '../shell/report-page';
import { readTheme, severityColor } from '../shell/theme';
import {
  DATABASE_DASHBOARD_HEADING,
  STORAGE_HEADINGS,
  TABLE_COLUMNS,
  databaseCards,
  databaseFindings,
  databaseNotes,
  storageCells,
  tableRows,
} from './model';
import type { DatabaseDashboardData } from './model';
import { isDatabaseDashboardMessage } from './protocol';

// The filter box and the page of the tables, kept for a hidden panel and a Refresh of the same connection.
const isSaved = isShape({
  connection: isString,
  tables: isOptional(isShape({ text: isString, page: isCount })),
}) as (value: unknown) => value is { readonly connection: string; readonly tables?: PagedView };

export const databaseDashboardPage = reportPage<DatabaseDashboardData>(
  'databaseDashboard',
  isDatabaseDashboardMessage,
  ({ context, mount }) => {
    let data: DatabaseDashboardData;
    let view: PagedView | undefined;

    const act = (action: 'storage' | 'checkpoint', table?: number): void =>
      context.post({ type: 'action', action, ...(table === undefined ? {} : { table }) });

    const save = (): void =>
      context.state.set({ connection: data.connection, ...(view === undefined ? {} : { tables: view }) });

    function storageSection(): HTMLElement[] {
      const { storage } = data;
      if (storage === undefined) return [];
      return [
        el('h2', undefined, `Storage of ${storage.schema}.${storage.table}`),
        storage.segments.length === 0
          ? note('DuckDB keeps no segments of this table: it has no rows.')
          : dataTable(
              STORAGE_HEADINGS,
              storage.segments.map((segments) => tableRow(storageCells(segments))),
            ),
      ];
    }

    function render(): void {
      const { figures } = data;
      const findings = databaseFindings(data);
      const header = pageHeader(context, {
        title: DATABASE_DASHBOARD_HEADING,
        subtitle: `${data.connection} · DuckDB ${figures.version} · ${data.file ?? 'in memory'}${data.readOnly ? ' · read-only' : ''} · read ${formatUtc(data.readAt)}`,
        refresh: 'Read the figures of the database again',
      });
      const tables = pagedTable<number>({
        columns: TABLE_COLUMNS,
        rows: tableRows(data),
        noun: ['table', 'tables'],
        noMatch: 'No table matches the filter.',
        none: 'The database has no tables.',
        text: view?.text ?? '',
        page: view?.page,
        onOpen: (index) => act('storage', index),
        onChange: (next) => {
          view = next;
          save();
        },
      });
      const main = el('main');
      main.append(
        cardGrid(databaseCards(data), severityColor(readTheme())),
        ...(findings.length === 0
          ? []
          : [
              el('h2', undefined, 'Findings'),
              ...findings.map((finding) =>
                findingCard({
                  severity: finding.severity === 'info' ? 'ok' : finding.severity,
                  title: finding.title,
                  body: [finding.detail],
                  actions: finding.checkpoint
                    ? [
                        actionButton(
                          'Open CHECKPOINT Script',
                          () => act('checkpoint'),
                          'Open CHECKPOINT in a SQL editor of the connection; it is not run',
                        ),
                      ]
                    : [],
                }),
              ),
            ]),
        el('h2', undefined, 'Tables'),
        ...(figures.tables.length === 0 ? [tables.table] : [tables.controls, tables.table]),
        ...storageSection(),
        ...databaseNotes(data).map((line) => note(line)),
      );
      mount(header, main);
    }

    return {
      show(next) {
        data = next;
        const saved = context.state.get();
        view = isSaved(saved) && saved.connection === next.connection ? saved.tables : undefined;
        render();
        save();
      },
      redraw: render,
    };
  },
);
