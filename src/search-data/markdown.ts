import { capRows, code, markdownTable, markdownText, reportHeadingLine } from '../markdown';
import { count, formatUtc } from '../shell/model';
import { emptyText, optionsText, progressText, searchObject, tableName, valuesText } from './model';
import type { SearchData } from './model';

/** The columns with hits and the tables not searched that the document lists; the page lists all. */
const ROWS = 200;

/** The Markdown of a search; names and values from the lake, and the text searched for, are code. */
export function searchMarkdown(data: SearchData): string {
  const hits = capRows(data.hits, ROWS);
  const missed = capRows(data.notSearched, ROWS);
  return [
    reportHeadingLine('Search Data', data.connection, searchObject(data.scope)),
    '',
    `Searched for ${code(data.options.text)}: ${optionsText(data.options)}. ${data.plain ? 'S' : `Snapshot @${data.snapshot}, s`}tarted ${formatUtc(data.startedAt)}.`,
    '',
    `${progressText(data)}.`,
    ...(data.message === undefined ? [] : ['', markdownText(data.message)]),
    '',
    ...(data.hits.length === 0
      ? [emptyText(data)]
      : markdownTable(
          ['Table', 'Column', 'Hits', 'Values found'],
          hits.shown.map((hit) => [
            code(tableName(data, hit.tableId)),
            code(hit.column),
            count(hit.hits),
            code(valuesText(hit)),
          ]),
        )),
    ...hits.omitted,
    ...(data.notSearched.length === 0
      ? []
      : [
          '',
          '## Not searched',
          '',
          ...markdownTable(
            ['Table', 'Why'],
            missed.shown.map((entry) => [code(tableName(data, entry.tableId)), code(entry.message)]),
          ),
          ...missed.omitted,
        ]),
    '',
  ].join('\n');
}
