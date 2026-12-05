// HTML pages in the look of aantje: one self-contained file, with its CSS inline, no script and no resource from
// elsewhere, so that it opens with a double-click anywhere and shows the same everywhere. A header with the logo of
// aantje, a title and a line of facts, then a body: the table of the HTML export (#504); a chart or a notebook later.
// Every text is escaped here; only the body of `htmlDocument` is markup that its caller built from escaped parts.
import { HOUSE } from '../shell/house-colors';
import { escapeHtml } from '../html-escape';
import { count } from '../shell/numbers';

/** One fact of the line below the title, e.g. `Connection` and the name of the connection. */
export interface HtmlFact {
  readonly label: string;
  readonly value: string;
}

/** The header of a page: the title (the name of a table, or `result-<n>`), the facts and the logo of aantje. */
export interface HtmlPage {
  readonly title: string;
  readonly facts: readonly HtmlFact[];
  /** The logo of aantje as a `data:image/png;base64,` URI; any other value, or none, leaves the header without it. */
  readonly logo?: string;
}

/** A column of a table: its name, its DuckDB type (shown below the name) and whether its values are numbers. */
export interface HtmlColumn {
  readonly name: string;
  readonly type: string;
  readonly number: boolean;
}

/** Rows above which aantje asks before it writes an HTML table: a browser lays out every row of the page. */
export const HTML_ASK_ROWS = 10_000;

// Light first; dark by the colour scheme of the system that opens the file. Navy, orange and slate are those of the logo
// (docs/en/branding.md); in a dark scheme navy and slate get their lighter steps and the logo lies on a white tile, as
// in the header of a report, so that its navy outline stays visible.
const CSS = [
  `:root{color-scheme:light dark;--bg:#ffffff;--text:#1f2328;--muted:#59636e;--dim:#7d8796;--line:#d8dee4;--stripe:#f3f5f8;--title:${HOUSE.navy};--head:${HOUSE.slate};--on-head:#ffffff;--accent:${HOUSE.orange}}`,
  `@media (prefers-color-scheme:dark){:root{--bg:#1e1e1e;--text:#d4d4d4;--muted:#a0a8b4;--dim:#808a98;--line:#3a3f47;--stripe:#262a30;--title:#5a91d7;--head:#a9bcd8;--on-head:${HOUSE.navy}}.logo{background:#ffffff;border-radius:6px}}`,
  'body{margin:0;padding:24px;background:var(--bg);color:var(--text);font:13px/1.45 system-ui,-apple-system,"Segoe UI",Roboto,sans-serif}',
  'header{display:flex;align-items:flex-start;gap:12px;margin-bottom:16px;padding-bottom:12px;border-bottom:3px solid var(--accent)}',
  // As tall as the title (1.4 em) and the line below it (1 em), at a line height of 1.25 with 2 px between them.
  '.logo{flex:none;width:auto;height:calc(3em + 2px)}',
  'h1{margin:0;font-size:1.4em;line-height:1.25;color:var(--title);overflow-wrap:anywhere}',
  '.facts{margin:2px 0 0;line-height:1.25;color:var(--muted)}',
  '.facts span{white-space:nowrap}.facts span+span::before{content:" \\00b7  "}.facts b{font-weight:600;color:var(--text)}',
  'table{border-collapse:collapse;font-variant-numeric:tabular-nums}',
  'th{position:sticky;top:0;padding:5px 10px;text-align:left;vertical-align:bottom;background:var(--head);color:var(--on-head);border-bottom:2px solid var(--accent)}',
  'th .name{display:block;font-weight:600}th .type{display:block;font-weight:400;font-size:.85em;opacity:.8}',
  'td{padding:3px 10px;vertical-align:top;border-bottom:1px solid var(--line);white-space:pre-wrap;overflow-wrap:anywhere}',
  'tbody tr:nth-child(even){background:var(--stripe)}',
  '.n{text-align:right;white-space:nowrap}td.null{color:var(--dim);font-style:italic}',
  '@media print{th{position:static}}',
].join('\n');

// Only a PNG in base64 goes into the page: no address, so the file loads nothing from elsewhere.
const LOGO = /^data:image\/png;base64,[A-Za-z0-9+/]+={0,2}$/;

/** The start of a page up to its body: the document head with the CSS, then the header with logo, title and facts. */
export function htmlHead(page: HtmlPage): string {
  const logo =
    page.logo !== undefined && LOGO.test(page.logo) ? `<img class="logo" src="${page.logo}" alt="">\n` : '';
  const facts = page.facts
    .map(({ label, value }) => `<span>${escapeHtml(label)} <b>${escapeHtml(value)}</b></span>`)
    .join('');
  return [
    '<!DOCTYPE html>',
    '<html lang="en">',
    '<head>',
    '<meta charset="utf-8">',
    '<meta name="viewport" content="width=device-width, initial-scale=1">',
    '<meta name="color-scheme" content="light dark">',
    '<meta name="generator" content="aantje">',
    `<title>${escapeHtml(page.title)}</title>`,
    `<style>\n${CSS}\n</style>`,
    '</head>',
    '<body>',
    '<header>',
    `${logo}<div><h1>${escapeHtml(page.title)}</h1>`,
    `<p class="facts">${facts}</p></div>`,
    '</header>',
    '<main>',
    '',
  ].join('\n');
}

/** The end of a page after its body. */
export const HTML_FOOT = '</main>\n</body>\n</html>\n';

/** A whole page: the head, the body as it is (markup of escaped parts), the foot. */
export function htmlDocument(page: HtmlPage, body: string): string {
  return `${htmlHead(page)}${body}${HTML_FOOT}`;
}

/** The start of a table: each column with its name and, below it, its type; then the start of the rows. */
export function htmlTableHead(columns: readonly HtmlColumn[]): string {
  const cells = columns.map(
    ({ name, type, number }) =>
      `<th${number ? ' class="n"' : ''}><span class="name">${escapeHtml(name)}</span><span class="type">${escapeHtml(type)}</span></th>`,
  );
  return `<table>\n<thead>\n<tr>${cells.join('')}</tr>\n</thead>\n<tbody>\n`;
}

/** The end of the rows and of the table. */
export const HTML_TABLE_FOOT = '</tbody>\n</table>\n';

/** A NULL cell: the word NULL, which the CSS dims and sets in italics. */
export const HTML_NULL_CELL = '<td class="null">NULL</td>';

/** Where a cell with a value starts: a number is right aligned. */
export function htmlCellStart(number: boolean): string {
  return number ? '<td class="n">' : '<td>';
}

export const HTML_CELL_END = '</td>';

/** One cell from the text of its value, escaped; null for NULL. */
export function htmlCell(text: string | null, number: boolean): string {
  return text === null ? HTML_NULL_CELL : `${htmlCellStart(number)}${escapeHtml(text)}${HTML_CELL_END}`;
}

/** A whole table from the texts of its values, null for NULL. */
export function htmlTable(
  columns: readonly HtmlColumn[],
  rows: readonly (readonly (string | null)[])[],
): string {
  const lines = rows.map(
    (row) =>
      `<tr>${columns.map(({ number }, index) => htmlCell(row[index] ?? null, number)).join('')}</tr>\n`,
  );
  return `${htmlTableHead(columns)}${lines.join('')}${HTML_TABLE_FOOT}`;
}

/** The replacements of `escapeHtml` for DuckDB's `replace`, in the order they must run (`&` first). */
export const SQL_HTML_ESCAPES: readonly (readonly [string, string])[] = [
  ['&', '&amp;'],
  ['<', '&lt;'],
  ['>', '&gt;'],
  ['"', '&quot;'],
  ["'", '&#39;'],
];

/** What the header of an exported table says that its rows do not: where they come from; and the logo of aantje. */
export interface ExportOrigin {
  readonly connection?: string;
  /** E.g. `@12`, `latest` or `@16 → @18`. */
  readonly snapshot?: string;
  readonly logo?: string;
}

/**
 * The header of an exported table: its name (or `result-<n>`) as the title, then the connection, the snapshot, the
 * number of rows and the time of the export.
 */
export function exportPage(title: string, rows: number, origin: ExportOrigin, at = new Date()): HtmlPage {
  const { connection, snapshot, logo } = origin;
  return {
    title,
    facts: [
      ...(connection === undefined ? [] : [{ label: 'Connection', value: connection }]),
      ...(snapshot === undefined ? [] : [{ label: 'Snapshot', value: snapshot }]),
      { label: 'Rows', value: count(rows) },
      { label: 'Exported', value: localTime(at) },
    ],
    ...(logo === undefined ? {} : { logo }),
  };
}

const two = (value: number): string => String(value).padStart(2, '0');

/** `2026-12-04 11:32 UTC+01:00`: the local time of the machine with its offset. */
export function localTime(at: Date): string {
  const offset = -at.getTimezoneOffset();
  const sign = offset < 0 ? '-' : '+';
  const zone = `UTC${sign}${two(Math.floor(Math.abs(offset) / 60))}:${two(Math.abs(offset) % 60)}`;
  const day = `${at.getFullYear()}-${two(at.getMonth() + 1)}-${two(at.getDate())}`;
  return `${day} ${two(at.getHours())}:${two(at.getMinutes())} ${zone}`;
}
