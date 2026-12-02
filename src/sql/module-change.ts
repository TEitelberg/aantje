import { foldIdentifier } from '../catalog/ddl';
import { MODULE_STATEMENTS } from '../optional/sql';
import { NAME_SLOT, STRING_SLOT } from '../optional/types';
import { isClose, isDot, isOpen, isWord, keywordOf, unquote } from './tokens';
import { writesOnlyInModule } from './statement-kind';
import type { KindToken } from './statement-kind';

// What a statement changes when it does not change the lake (#175). A catalog that an optional module attached is not the
// lake: a statement that writes only there asks for no commit message, runs in no transaction of its own, and after it the
// explorer reads the module's levels again, not the lake's. Judged by DuckDB's tokens, as `statementKind` is.

// The words that may stand between the verb of a statement and the name of its target.
const IF_EXISTS = ['IF', 'EXISTS'];
const IF_NOT_EXISTS = ['IF', 'NOT', 'EXISTS'];
// The words between CREATE and the kind of object: CREATE OR REPLACE TEMP TABLE.
const CREATE_PREFIX = new Set(['OR', 'REPLACE', 'TEMP', 'TEMPORARY', 'PERSISTENT']);
// The keywords that start the statement of a WITH: the first of them outside parentheses is it.
const STATEMENT_WORDS = new Set(['INSERT', 'UPDATE', 'DELETE', 'MERGE']);

const words = (tokens: readonly KindToken[]): (string | undefined)[] =>
  tokens.map((token) => keywordOf(token));

/** The index after `expected` (in order, case folded) at `at`, or -1 when the tokens there say something else. */
function skip(tokens: readonly KindToken[], at: number, expected: readonly string[]): number {
  const found = words(tokens.slice(at, at + expected.length));
  return expected.every((word, index) => found[index] === word) ? at + expected.length : -1;
}

/** The first part of the name at `at`: the catalog a qualified name addresses; undefined for no name. */
function nameAt(tokens: readonly KindToken[], at: number): string | undefined {
  const [first, next] = [tokens[at], tokens[at + 1]];
  if (!first || !isWord(first) || !next || !isDot(next)) return undefined;
  return foldIdentifier(unquote(first.word));
}

/** The statement word of a statement, past a WITH and its parentheses, with its index. */
function statementAt(tokens: readonly KindToken[]): number {
  let depth = 0;
  for (const [index, token] of tokens.entries()) {
    if (isOpen(token)) depth++;
    else if (isClose(token)) depth--;
    else if (depth === 0) {
      const keyword = keywordOf(token);
      if (
        keyword !== undefined &&
        (STATEMENT_WORDS.has(keyword) || ['CREATE', 'DROP', 'ALTER', 'TRUNCATE', 'COMMENT'].includes(keyword))
      ) {
        return index;
      }
    }
  }
  return -1;
}

// Where the name of the target starts, by the verb of the statement: the index after what stands between them, or -1
// when the statement says something else (CREATE INDEX has no table to name).
type Skipper = (tokens: readonly KindToken[], name: number) => number;
const optional = (tokens: readonly KindToken[], name: number, expected: readonly string[]): number =>
  name >= 0 && skip(tokens, name, expected) >= 0 ? name + expected.length : name;

const AFTER_VERB: Readonly<Record<string, Skipper>> = {
  // INSERT OR REPLACE INTO t, INSERT OR IGNORE INTO t
  INSERT: (tokens, name) => skip(tokens, keywordOf(tokens[name]) === 'OR' ? name + 2 : name, ['INTO']),
  UPDATE: (tokens, name) => (keywordOf(tokens[name]) === 'ONLY' ? name + 1 : name),
  DELETE: (tokens, name) => skip(tokens, name, ['FROM']),
  MERGE: (tokens, name) => skip(tokens, name, ['INTO']),
  TRUNCATE: (tokens, name) => (keywordOf(tokens[name]) === 'TABLE' ? name + 1 : name),
  CREATE: (tokens, name) => {
    let at = name;
    while (CREATE_PREFIX.has(keywordOf(tokens[at]) ?? '')) at++;
    return optional(tokens, skip(tokens, at, ['TABLE']), IF_NOT_EXISTS);
  },
  DROP: (tokens, name) => optional(tokens, skip(tokens, name, ['TABLE']), IF_EXISTS),
  ALTER: (tokens, name) => optional(tokens, skip(tokens, name, ['TABLE']), IF_EXISTS),
  COMMENT: (tokens, name) => {
    const on = skip(tokens, name, ['ON']);
    return on >= 0 && ['TABLE', 'COLUMN'].includes(keywordOf(tokens[on]) ?? '') ? on + 1 : -1;
  },
};

/**
 * The catalog that a writing statement addresses by a qualified name, or undefined: INSERT INTO, UPDATE, DELETE FROM,
 * MERGE INTO, TRUNCATE, CREATE TABLE, DROP TABLE, ALTER TABLE and COMMENT ON TABLE or COLUMN. A name with one part
 * addresses the schema of the lake and never a catalog of a module.
 */
export function targetCatalog(tokens: readonly KindToken[]): string | undefined {
  const at = statementAt(tokens);
  const verb = keywordOf(tokens[at]);
  const skipper = verb === undefined ? undefined : AFTER_VERB[verb];
  const name = skipper?.(tokens, at + 1) ?? -1;
  return name < 0 ? undefined : nameAt(tokens, name);
}

// A string is told by its quote and not by the type of its token: DuckDB's tokenizer calls the string after ALTER TABLE a
// table name (it takes a string for one).
const isString = (token: KindToken | undefined): boolean => token?.word.startsWith("'") === true;

// The tokens after `at` that a slot word takes: the string, or a name of up to three unquoted parts as `a.b.c`; the index
// after them, or -1.
function afterSlot(tokens: readonly KindToken[], at: number, slot: string): number {
  if (slot === STRING_SLOT) return isString(tokens[at]) ? at + 1 : -1;
  let end = at;
  for (let part = 1; ; part++) {
    const word = tokens[end];
    if (!word || isString(word) || keywordOf(word) === undefined) return -1;
    end++;
    const dot = tokens[end];
    if (part === 3 || !dot || !isDot(dot)) return end;
    end++;
  }
}

// Whether the tokens start with the words of an entry; a slot word takes the tokens that it stands for.
function startsWith(tokens: readonly KindToken[], entry: readonly string[]): boolean {
  let at = 0;
  for (const word of entry) {
    if (word === STRING_SLOT || word === NAME_SLOT) at = afterSlot(tokens, at, word);
    else if (keywordOf(tokens[at]) === word) at++;
    else return false;
    if (at < 0) return false;
  }
  return true;
}

/**
 * Whether the statement starts with the words of a statement that a module adds to SQL (`MODULE_STATEMENTS`); with
 * `changing`, only of those whose words say that they change the module.
 */
export function startsModuleStatement(tokens: readonly KindToken[], changing = false): boolean {
  const start = tokens.filter((token) => !isOpen(token));
  return MODULE_STATEMENTS.some((entry) => (entry.changes || !changing) && startsWith(start, entry.words));
}

/**
 * Whether a statement that writes changes only the catalog of a module (`catalogs`, folded names) and not the lake: it
 * addresses one of them by its target, it is a statement of the module that names a dataset by its path, or it is a
 * query whose only writes are calls of the functions of a module (#206).
 */
export function changesOnlyModule(tokens: readonly KindToken[], catalogs: ReadonlySet<string>): boolean {
  if (startsModuleStatement(tokens, true) || writesOnlyInModule(tokens)) return true;
  const target = targetCatalog(tokens);
  return target !== undefined && catalogs.has(target);
}
