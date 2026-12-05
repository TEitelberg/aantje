// Excel files (#504): DuckDB's core extension `excel` writes them with `COPY ... (FORMAT xlsx)`; aantje has no writer of
// its own. What DuckDB 2.0.1 writes (docs/en/data-access.md#export): numbers as number cells with all their digits,
// which Excel keeps to 15 significant digits; DATE, TIME and TIMESTAMP as date cells; BOOLEAN as TRUE and FALSE; NULL
// as an empty cell; everything else as text. aantje changes what Excel would not read as DuckDB writes it: a struct,
// map, list or array becomes its JSON text (DuckDB would write its own text form), and a NaN or infinite number or date
// an empty cell (DuckDB would write `nan` or `inf` into a number cell, which Excel calls a damaged file).
import { quoteIdentifier } from '../catalog/ddl';
import { count } from '../shell/numbers';

/** Installs and loads the extension where an engine sets up; the autoload of extensions stays off. */
export const EXCEL_EXTENSION: readonly string[] = ['INSTALL excel', 'LOAD excel'];

/** The subject of the message when the extension cannot be installed or loaded (`extensionFailure`). */
export const EXCEL_SUBJECT = "DuckDB's extension excel, which writes the Excel file,";

/** The rows of an Excel sheet; the header row is one of them. */
export const SHEET_ROWS = 1_048_576;

/** The most rows of data that one sheet holds below its header row. */
export const XLSX_MAX_ROWS = SHEET_ROWS - 1;

/** A struct, a map, a list or an array: written as its JSON text, as the grid shows it. */
export const NESTED_TYPE = /^(STRUCT|MAP)\(|\]$/;

// The types whose values may be NaN or infinite, which no cell of Excel holds.
const MAY_BE_INFINITE = /^(FLOAT|DOUBLE|DATE|TIMESTAMP(_S|_MS|_NS)?|TIMESTAMP WITH TIME ZONE)$/;

/**
 * The types that DuckDB writes as numbers, dates or booleans, which the text of the grid casts back to exactly; a
 * column of another type stays text, which DuckDB writes as it is anyway.
 */
export const XLSX_TYPED =
  /^(U?(TINYINT|SMALLINT|INTEGER|BIGINT|HUGEINT)|FLOAT|DOUBLE|DECIMAL\(\d+,\d+\)|BOOLEAN|DATE|TIME|TIME WITH TIME ZONE|TIMESTAMP(_S|_MS|_NS)?|TIMESTAMP WITH TIME ZONE)$/;

/** The value of `expr`, of the DuckDB type `type`, as the Excel file gets it. */
export function xlsxValue(expr: string, type: string): string {
  if (NESTED_TYPE.test(type)) return `CAST(to_json(${expr}) AS VARCHAR)`;
  return MAY_BE_INFINITE.test(type) ? `CASE WHEN isfinite(${expr}) THEN ${expr} END` : expr;
}

/** A column of the SELECT that the Excel file is written from: its value under its own name, the header of the sheet. */
export function xlsxColumn(expr: string, type: string, name: string): string {
  return `${xlsxValue(expr, type)} AS ${quoteIdentifier(name)}`;
}

/** The options of the `COPY` of an Excel file: one sheet with a header row of the column names. */
export const XLSX_OPTIONS = 'FORMAT xlsx, HEADER true';

/**
 * The message for a result with more rows than one sheet holds, when the engine refused it ("Sheet row limit ...
 * exceeded"); DuckDB then removes the file it began. Undefined for another failure.
 */
export function sheetLimitFailure(message: string): string | undefined {
  return /Sheet row limit of '?\d+'? rows exceeded/i.test(message) ? tooManyRows() : undefined;
}

/** Why a result of more rows than one sheet holds is not written as an Excel file. */
export function tooManyRows(rows?: number): string {
  const what = rows === undefined ? 'The result has more' : `These are ${count(rows)} rows`;
  return `An Excel sheet holds ${count(SHEET_ROWS)} rows, its header row included. ${what}, so no Excel file was written: filter the rows, or write CSV or Parquet.`;
}
