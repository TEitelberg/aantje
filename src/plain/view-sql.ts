// The parts of the `CREATE VIEW` statement that `duckdb_views().sql` holds: the column aliases and the query. DuckLake
// stores the query alone, and `json_serialize_sql`, the view DDL and the view guard work on it. The parts are found in
// the tokens of DuckDB's own `sql_tokenize`, never by parsing the text: the query starts after the first `AS` outside
// parentheses that follows `VIEW`, and ends before the terminating semicolon.

/** One token as `sql_tokenize` gives it: `start` counts UTF-8 bytes. */
export interface ViewToken {
  readonly start: number;
  readonly type: string;
  readonly word: string;
}

export interface ViewParts {
  /** The explicit column names (`CREATE VIEW v (a, b) AS ...`), unquoted; empty without them. */
  readonly columnAliases: readonly string[];
  /** The query, without the terminating semicolon. */
  readonly query: string;
}

/** The aliases and the query of a `CREATE VIEW` statement; undefined when the tokens show no `AS` after `VIEW`. */
export function viewParts(sql: string, tokens: readonly ViewToken[]): ViewParts | undefined {
  const bytes = Buffer.from(sql, 'utf8');
  const view = tokens.findIndex((token) => isKeyword(token, 'VIEW'));
  if (view < 0) return undefined;
  const aliases: string[] = [];
  let depth = 0;
  let inAliases = false;
  for (let index = view + 1; index < tokens.length; index++) {
    const token = tokens[index] as ViewToken;
    if (token.word === '(') {
      depth++;
      // The name ends before the first parenthesis: what follows up to its end are the column aliases.
      if (depth === 1) inAliases = true;
      continue;
    }
    if (token.word === ')') {
      depth--;
      if (depth === 0) inAliases = false;
      continue;
    }
    if (inAliases && depth === 1 && token.word !== ',') {
      aliases.push(unquote(token.word));
      continue;
    }
    if (depth === 0 && isKeyword(token, 'AS')) {
      const next = tokens[index + 1];
      if (next === undefined) return undefined;
      const last = tokens.at(-1) as ViewToken;
      const end = last.type === 'TERMINATOR' && last.word === ';' ? last.start : bytes.length;
      return { columnAliases: aliases, query: bytes.subarray(next.start, end).toString('utf8').trim() };
    }
  }
  return undefined;
}

const isKeyword = (token: ViewToken, word: string): boolean =>
  token.type === 'KEYWORD' && token.word.toUpperCase() === word;

/** A name as written in DuckDB's SQL: `"B b"` is `B b`, an embedded `""` is one quote. */
export function unquote(word: string): string {
  return word.length >= 2 && word.startsWith('"') && word.endsWith('"')
    ? word.slice(1, -1).replaceAll('""', '"')
    : word;
}
