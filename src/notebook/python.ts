/** The library of the DataFrame that the query cell of a notebook returns (#557). */
export type DataFrameLibrary = 'pandas' | 'polars';

/** What a notebook installs for its library, the method of DuckDB's relation that returns its DataFrame, and its name. */
export const DATA_FRAMES: Readonly<
  Record<DataFrameLibrary, { readonly packages: string; readonly method: string; readonly name: string }>
> = {
  pandas: { packages: 'pandas', method: 'df', name: 'pandas' },
  // DuckDB hands a relation to Polars as Arrow, through pyarrow.
  polars: { packages: 'polars pyarrow', method: 'pl', name: 'Polars' },
};

/** The kernel line of the title cell: what the first code cell installs. */
export function kernelLine(library: DataFrameLibrary): string {
  return `- **Kernel:** select a Python 3 kernel in the Jupyter extension. The first code cell installs \`duckdb\` and ${DATA_FRAMES[
    library
  ].packages
    .split(' ')
    .map((name) => `\`${name}\``)
    .join(
      ' and ',
    )}; if the import fails afterwards, restart the kernel and run the cells again from the second code cell.`;
}

const SHORT_ESCAPES: Readonly<Record<string, string>> = {
  '\\': '\\\\',
  "'": "\\'",
  '\n': '\\n',
  '\r': '\\r',
  '\t': '\\t',
};

// Control, format (bidirectional overrides could hide code), separator and surrogate characters; other text is valid.
const ESCAPED = /[\\'\n\r\t]|[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Cs}]/gu;

/** A Python string literal that evaluates to exactly `value`; `triple` writes `'''...'''`. */
export function pyString(value: string, triple = false): string {
  const quote = triple ? "'''" : "'";
  return quote + value.replace(ESCAPED, escape) + quote;
}

function escape(character: string): string {
  const short = SHORT_ESCAPES[character];
  if (short !== undefined) {
    return short;
  }
  const code = character.codePointAt(0) ?? 0;
  if (code < 0x100) {
    return `\\x${hex(code, 2)}`;
  }
  return code < 0x10000 ? `\\u${hex(code, 4)}` : `\\U${hex(code, 8)}`;
}

function hex(code: number, digits: number): string {
  return code.toString(16).padStart(digits, '0');
}
