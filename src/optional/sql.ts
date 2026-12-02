// The stand-in of the optional module in the SQL editor: no PRAGMA of it writes. The names of the PRAGMAs that the module
// adds and that change the lake, by the start of their name.
export const WRITING_PRAGMA_PREFIXES: readonly string[] = [];

/**
 * The functions of the modules that change a dataset of theirs, by the start of their name. A query that calls one of
 * them writes (#206): an assistant may not change a dataset by a statement that looks like a read.
 */
export const WRITING_FUNCTION_PREFIXES: readonly string[] = [];

/**
 * The table functions of the modules that read a dataset by its path, by the start of their name. While
 * aantje.mcp.maxRows is 0 the plan of `explain` would show what they bind (its columns), so they are refused there.
 */
export const FILE_FUNCTION_PREFIXES: readonly string[] = [];

/**
 * A statement that a module adds to SQL and that a DuckDB without its extension cannot parse: the words it starts with, in
 * upper case, and whether the words alone say that it changes the module. A word that is `STRING_SLOT` or `NAME_SLOT`
 * (`types.ts`) stands for a string literal, such as the path of a dataset, or for a name; so a statement of the module is
 * told from a statement of DuckDB that starts with the same words.
 */
export interface ModuleStatement {
  readonly words: readonly string[];
  /**
   * Whether the words alone say that it changes a catalog of the module and no part of the lake (#175). It is false when
   * the words do not decide it: for a statement that only reads, and for one whose `NAME_SLOT` is its target, which is
   * judged by the catalog of that target (`targetCatalog`).
   */
  readonly changes: boolean;
}

/**
 * The statements of the modules, such as `OPTIMIZE` or `CREATE INDEX`, which change a catalog of theirs without naming it
 * (a dataset is addressed by its path), and those that only read it. The editor shows no syntax error in any of them; one
 * that changes asks for no commit message, because it changes no part of the lake (#175).
 */
export const MODULE_STATEMENTS: readonly ModuleStatement[] = [];
