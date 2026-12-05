// The SQL of Search Data: one query per table that counts the rows each chosen column matches and keeps a few of the
// values found, and the statement that Open writes. The text is bound (or, on a Quack catalog, a session variable);
// names are quoted identifiers. DuckDB compares, with its own functions.
import { qualifiedName, quoteIdentifier, quoteLiteral } from '../catalog/ddl';
import { LIMIT_CLAUSE, atVersion, timeTravelNote } from '../script';
import { VALUE_CHARS, VALUES_SHOWN } from './model';
import type { ColumnKind, SearchOptions } from './model';

/** A column of a table with its kind. */
export interface SearchColumn {
  readonly name: string;
  readonly kind: ColumnKind;
}

/**
 * The kind of a column by its DuckDB type: `VARCHAR` and `JSON` are text; structs, maps, unions, lists, arrays and
 * variants are nested; every other type is a plain value that DuckDB casts to text.
 */
export function columnKind(type: string): ColumnKind {
  // First: a list of texts is `VARCHAR[]`.
  if (/^(STRUCT|MAP|UNION)\(|\]$|^VARIANT$/.test(type)) return 'nested';
  return /^(VARCHAR|JSON)\b/.test(type) ? 'text' : 'scalar';
}

/** The columns of the chosen kinds, in the order of the table. */
export function searchedColumns(
  described: readonly { readonly name: string; readonly type: string }[],
  options: Pick<SearchOptions, 'kinds'>,
): SearchColumn[] {
  return described
    .map(({ name, type }) => ({ name, kind: columnKind(type) }))
    .filter(({ kind }) => options.kinds.includes(kind));
}

/**
 * The text of a column's value: its cast to `VARCHAR`, or for a nested value its JSON text. DuckDB drops the cast of a
 * `VARCHAR` column (a filter still reaches the scan); a `JSON` column needs it, or `=` would read the text as JSON.
 */
export function valueExpression(column: SearchColumn): string {
  const name = quoteIdentifier(column.name);
  return column.kind === 'nested' ? `CAST(to_json(${name}) AS VARCHAR)` : `CAST(${name} AS VARCHAR)`;
}

/** Whether `value` (an expression of text) matches `text` (an expression: the parameter, a variable or a literal). */
export function matchCondition(
  value: string,
  options: Omit<SearchOptions, 'text' | 'kinds'>,
  text: string,
): string {
  const { match, caseSensitive } = options;
  switch (match) {
    case 'contains':
      return caseSensitive ? `contains(${value}, ${text})` : `contains(lower(${value}), lower(${text}))`;
    case 'whole':
      return caseSensitive ? `${value} = ${text}` : `lower(${value}) = lower(${text})`;
    case 'regex':
      return caseSensitive ? `regexp_matches(${value}, ${text})` : `regexp_matches(${value}, ${text}, 'i')`;
  }
}

/**
 * One query over a table: for each column, the rows that match and up to `VALUES_SHOWN` different values found (the
 * most frequent ones by DuckDB's `approx_top_k`, each cut a character after `VALUE_CHARS`). Only the rows where some
 * column matches are aggregated. The result is one row: count and values of the first column, then of the next.
 */
export function searchQuery(
  relation: string,
  columns: readonly SearchColumn[],
  options: SearchOptions,
  text: string,
): string {
  const values = columns.map((column, index) => `${valueExpression(column)} AS v${index}`);
  const matches = columns.map((_, index) => `${matchCondition(`v${index}`, options, text)} AS m${index}`);
  const figures = columns.flatMap((_, index) => [
    `count(*) FILTER (WHERE m${index})`,
    `approx_top_k(left(v${index}, ${VALUE_CHARS + 1}), ${VALUES_SHOWN}) FILTER (WHERE m${index})`,
  ]);
  const any = columns.map((_, index) => `m${index}`).join(' OR ');
  return [
    `SELECT ${figures.join(', ')}`,
    `FROM (SELECT *, ${matches.join(', ')} FROM (SELECT ${values.join(', ')} FROM ${relation}))`,
    `WHERE ${any}`,
  ].join('\n');
}

/** Checks a regular expression before any table is read: DuckDB refuses one it cannot compile. */
export const regexCheckQuery = (text: string): string => `SELECT regexp_matches('', ${text})`;

/** What Open writes for a column: the rows of the table whose column matches, at the pinned snapshot; nothing runs. */
export function openStatement(
  table: { readonly schema: string; readonly name: string },
  column: SearchColumn,
  options: SearchOptions,
  pinned: number | undefined,
): string {
  return [
    ...timeTravelNote(pinned),
    'SELECT *',
    `FROM ${qualifiedName(table.schema, table.name)}${atVersion(pinned)}`,
    `WHERE ${matchCondition(valueExpression(column), options, quoteLiteral(options.text))}`,
    `${LIMIT_CLAUSE};`,
  ].join('\n');
}
