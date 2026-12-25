import { capRows, code, markdownTable, markdownText, visibleLine } from '../markdown';
import { formatUtc } from '../shell/model';
import {
  DATABASE_DASHBOARD_HEADING,
  STORAGE_HEADINGS,
  TABLE_COLUMNS,
  databaseCards,
  databaseFindings,
  databaseNotes,
  storageCells,
  tableCells,
  tableName,
} from './model';
import type { DatabaseDashboardData } from './model';

/** The tables the document lists; the page lists all. */
const TABLE_ROWS = 100;

/** The Markdown of the dashboard; every name from the database is code, everything else of it plain text. */
export function databaseDashboardMarkdown(data: DatabaseDashboardData): string {
  const findings = databaseFindings(data);
  const { shown, omitted } = capRows(data.figures.tables, TABLE_ROWS);
  const { storage } = data;
  return [
    `# ${markdownText(visibleLine(`${DATABASE_DASHBOARD_HEADING} · ${data.connection}`))}`,
    '',
    `DuckDB ${markdownText(data.figures.version)}, ${data.file === null ? 'in memory' : code(data.file)}${data.readOnly ? ', read-only' : ''}, read ${formatUtc(data.readAt)}.`,
    '',
    ...markdownTable(
      ['Figure', 'Value'],
      databaseCards(data).map((card) => [
        card.label,
        `${card.label === 'Largest table' && card.value !== 'none' ? code(card.value) : markdownText(card.value)}${card.detail === undefined ? '' : ` (${markdownText(card.detail)})`}`,
      ]),
    ),
    '',
    ...(findings.length === 0
      ? []
      : [
          '## Findings',
          '',
          ...findings.map(
            (finding) =>
              `- **${finding.severity}**: ${markdownText(finding.title)}. ${markdownText(finding.detail)}`,
          ),
          '',
        ]),
    '## Tables',
    '',
    ...markdownTable(
      TABLE_COLUMNS.map((column) => column.label),
      shown.map((table) => {
        const [rows = '', columns = '', indexes = '', key = '', comment = ''] = tableCells(table);
        return [code(tableName(table)), rows, columns, indexes, key, markdownText(comment)];
      }),
    ),
    ...omitted,
    '',
    ...(storage === undefined
      ? []
      : [
          `## Storage of ${code(`${storage.schema}.${storage.table}`)}`,
          '',
          ...markdownTable(
            [...STORAGE_HEADINGS],
            storage.segments.map((segments) => {
              const [column = '', type = '', compression = '', ...rest] = storageCells(segments);
              return [code(column), markdownText(type), markdownText(compression), ...rest];
            }),
          ),
          '',
        ]),
    '## Notes',
    '',
    ...databaseNotes(data).map((line) => `- ${markdownText(line)}`),
    '',
  ].join('\n');
}
