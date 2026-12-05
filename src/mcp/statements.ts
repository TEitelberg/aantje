// What the MCP tools check before a statement runs: exactly one statement, judged on DuckDB's tokens as the SQL editor
// cuts a script; for the tools that execute it, a statement that only reads (`statementKind`, which fails closed). Free of
// the VS Code API.
import type { SqlTokenizer } from '../dependencies/parser';
import { splitScript, statementSpans, withoutBom } from '../sql/script';
import type { Token } from '../sql/script';
import { startsModuleStatement } from '../sql/module-change';
import { statementKind } from '../sql/statement-kind';
import { keywordOf } from '../sql/tokens';
import { ToolError } from './catalog';

// The statements that show a relation. `statementKind` calls them `keeps` (the editor does not offer Analysis for them),
// but DuckDB takes each of them as a relation inside parentheses, where the guard judges it as it judges a SELECT.
const SHOWING = new Set(['DESCRIBE', 'SUMMARIZE', 'SHOW']);

export interface CheckedStatement {
  /**
   * The statement without its terminator and without the comments before it; a comment after its last token stays, as in
   * `splitScript`. This is the text that is judged and that runs. A `DESCRIBE`, `SUMMARIZE` or `SHOW` is
   * `SELECT * FROM (...)` of it.
   */
  readonly sql: string;
  readonly tokens: readonly Token[];
}

/**
 * The one statement of the text, and only one that DuckDB's tokens show to read. The sessions of the tools attach the
 * lake read-only, where DuckDB cannot even plan a change, so EXPLAIN of a change would fail all the same.
 */
export async function oneStatement(tokenizer: SqlTokenizer, text: string): Promise<CheckedStatement> {
  const source = withoutBom(text);
  const tokens = await tokenizer.tokenize(source);
  const spans = statementSpans(tokens);
  const [span] = spans;
  if (!span) throw new ToolError('The text holds no statement.');
  if (spans.length > 1) {
    throw new ToolError(`The text holds ${spans.length} statements; send one statement per call.`, 'refused');
  }
  const [statement] = splitScript(source, tokens);
  const body = statement?.sql ?? source.trim();
  // A `SHOW` of a module (`SHOW INDEXES ON ...`) is no relation of DuckDB: it stays a statement that keeps, and is refused.
  const showing = SHOWING.has(keywordOf(span.tokens[0]) ?? '') && !startsModuleStatement(span.tokens);
  // The newline ends a line comment that closes the statement, which would hide the parenthesis.
  const sql = showing ? `SELECT * FROM (${body}\n)` : body;
  const judged = showing ? await tokenizer.tokenize(sql) : span.tokens;
  if (statementKind(judged) !== 'reads') {
    const names = keywordNames(judged);
    throw new ToolError(
      `Only a statement that reads is taken (SELECT, FROM, TABLE, WITH ... SELECT, a VALUES list, DESCRIBE, SUMMARIZE, SHOW; the last three run as SELECT * FROM (...)). To check a change such as CREATE OR REPLACE VIEW, explain its SELECT; open the change itself with open_sql.${
        names.length === 0
          ? ''
          : ` It reads when ${names.map((name) => `"${name}"`).join(', ')} ${names.length === 1 ? 'is' : 'are'} quoted: an unquoted name that is also a keyword is taken as the keyword.`
      }`,
      'refused',
    );
  }
  return { sql, tokens: judged };
}

// A longer statement gets no hint: each word is judged once more.
const MAX_HINT_TOKENS = 2000;

/**
 * The unquoted words of the statement that make it no statement that reads, and that, quoted as a name, make it one (#434):
 * `SELECT * FROM load` reads once `load` is `"load"`. The judgement is `statementKind`'s, so no list of keywords is kept
 * here.
 */
function keywordNames(tokens: readonly Token[]): string[] {
  if (tokens.length > MAX_HINT_TOKENS) return [];
  // The first word says what the statement is; quoting it makes no statement that reads. A word is quoted wherever it
  // stands, as a name is (`WITH query(a) AS (...) SELECT * FROM query`).
  const words = new Set(tokens.slice(1).flatMap((token) => keywordOf(token) ?? []));
  return [...words].flatMap((word) => {
    const quoted = tokens.map((token, at) =>
      at > 0 && keywordOf(token) === word ? { ...token, type: 'IDENTIFIER', word: `"${token.word}"` } : token,
    );
    const spelled = tokens.slice(1).find((token) => keywordOf(token) === word)?.word ?? word;
    return statementKind(quoted) === 'reads' ? [spelled] : [];
  });
}
