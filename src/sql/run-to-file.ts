import { basename } from 'node:path';
import { LAKE } from '../data/attach';
import { extensionFailure, firstLine } from '../duckdb/messages';
import { AantjeError, messageOf } from '../errors';
import {
  copyStatement,
  countQuery,
  countsFirst,
  describeQuery,
  fileWriteFailure,
  needsColumns,
  queryOffset,
  shownPath,
} from '../export/copy';
import type { BoundColumn, ExportTarget } from '../export/copy';
import { EXCEL_EXTENSION, EXCEL_SUBJECT, sheetLimitFailure } from '../export/excel';
import { pendingFile, wrapFile } from '../export/file';
import { exportPage, HTML_FOOT, htmlHead } from '../export/html';
import type { ExportOrigin } from '../export/html';
import { groupedPlural } from '../shell/numbers';
import type { EditorRef, QueryEditors, QuietResult, RunAround, RunScript } from './editor';
import type { RunSummary } from './results';

/** The statement that Run to File writes: its text, where it starts in the document, and whether it only reads. */
export interface FileStatement {
  readonly text: string;
  readonly base: number;
  readonly readsOnly: boolean;
}

/**
 * Why Run to File does not run the statement, or undefined when it may: it writes the result of a statement that is known
 * to only read, as Analysis runs only such a statement. A convenience, no permission check: the session runs any SQL.
 */
export function fileRunRefusal(statement: Pick<FileStatement, 'readsOnly'>): string | undefined {
  return statement.readsOnly
    ? undefined
    : 'Run to File writes the result of a statement that only reads, and this one does more than read, or aantje cannot tell that it only reads. Nothing was run. Run it with Run Statement at Cursor, or write the COPY statement yourself.';
}

/** Where the rows of an HTML file come from, given the snapshot of the lake that the session read (`@12`), if any. */
export type OriginOf = (snapshot: string | undefined) => Promise<ExportOrigin>;

const plainOrigin: OriginOf = (snapshot) => Promise.resolve(snapshot === undefined ? {} : { snapshot });

/**
 * Run to File: the statement runs in the session of its editor as `COPY (<statement>) TO '<file>' (...)`, so it sees the
 * transaction, the temporary tables and the settings of that session; progress, Cancel and the results are those of a
 * run. A CSV file holds every value as DuckDB writes it. The Messages tab gets one line with the rows written and the
 * file, the Query History records the COPY statement as a run, and the explorer is not refreshed, because writing the
 * file changes no catalog. A failed or cancelled run leaves no partial file.
 *
 * For Markdown, HTML and Excel the session binds the statement (`DESCRIBE`) first, hidden from the results; Markdown and
 * HTML count the rows too, and `confirmRows` decides about a long table (`MARKDOWN_ASK_ROWS`, `HTML_ASK_ROWS`). Excel
 * loads DuckDB's extension `excel` into the session first. An HTML file gets its page around the table after the run:
 * the file's name as the title, `origin` (connection, logo) and the snapshot of the lake that the session reads. The
 * summary of the run, or undefined when nothing ran (no connection chosen, a run already active, a long table declined).
 */
export async function runToFile(
  editors: Pick<QueryEditors, 'run' | 'quiet' | 'ensureConnection'>,
  editor: EditorRef,
  statement: FileStatement,
  target: ExportTarget,
  confirmRows: (rows: number) => Promise<boolean> = () => Promise.resolve(true),
  origin: OriginOf = plainOrigin,
): Promise<RunSummary | undefined> {
  // Bound (and counted) first, so that a long table is asked about before anything is written.
  let prepared: Prepared | undefined;
  if (needsColumns(target)) {
    if (!(await editors.ensureConnection(editor))) return undefined;
    prepared = await prepare(editors, editor, statement.text, target);
    if (prepared.rows !== undefined && !(await confirmRows(prepared.rows))) return undefined;
  }
  const file = await pendingFile(target.path);
  const script: RunScript = {
    text: copyStatement(statement.text, target, prepared?.columns),
    base: statement.base - queryOffset(target),
    record: true,
    toFile: true,
  };
  const page =
    target.format === 'html'
      ? async (rows: number): Promise<void> => {
          const header = exportPage(titleOf(target.path), rows, await origin(prepared?.snapshot));
          await wrapFile(target.path, htmlHead(header), HTML_FOOT);
        }
      : undefined;
  const summary = await editors.run(editor, script, fileAround(target, page));
  if (!summary || summary.cancelled || summary.failed) await file.discard();
  return summary;
}

/** What the session told before the run: the bound columns, the rows of a table to read, the snapshot of the lake. */
interface Prepared {
  readonly columns: readonly BoundColumn[];
  readonly rows?: number;
  readonly snapshot?: string;
}

function prepare(
  editors: Pick<QueryEditors, 'quiet'>,
  editor: EditorRef,
  text: string,
  target: ExportTarget,
): Promise<Prepared> {
  return editors.quiet(
    editor.key,
    async (run) => {
      if (target.format === 'xlsx') await loadExcel(run);
      const columns = boundColumns((await run(describeQuery(text))).rows);
      const rows = countsFirst(target) ? Number((await run(countQuery(text))).rows[0]?.[0] ?? 0) : undefined;
      const snapshot = target.format === 'html' ? await lakeSnapshot(run) : undefined;
      return {
        columns,
        ...(rows === undefined ? {} : { rows }),
        ...(snapshot === undefined ? {} : { snapshot }),
      };
    },
    {
      progress:
        target.format === 'xlsx'
          ? "Loading DuckDB's extension excel..."
          : 'Counting the rows of the result...',
    },
  );
}

/** Installs and loads the extension `excel` in the session; its autoload stays off. */
async function loadExcel(run: (sql: string) => Promise<QuietResult>): Promise<void> {
  try {
    for (const sql of EXCEL_EXTENSION) await run(sql);
  } catch (cause) {
    if (cause instanceof AantjeError && cause.code === 'ABORTED') throw cause;
    throw extensionFailure(EXCEL_SUBJECT, firstLine(messageOf(cause)));
  }
}

/** The snapshot of the lake that the session reads now, as `@12`; undefined without a lake (a module's session). */
async function lakeSnapshot(run: (sql: string) => Promise<QuietResult>): Promise<string | undefined> {
  try {
    const id = (await run(`SELECT id FROM ${LAKE}.current_snapshot()`)).rows[0]?.[0];
    return id === undefined || id === null ? undefined : `@${String(id)}`;
  } catch (cause) {
    if (cause instanceof AantjeError && cause.code === 'ABORTED') throw cause;
    return undefined;
  }
}

/** The title of an HTML file: its name without the extension. */
function titleOf(path: string): string {
  return basename(path).replace(/\.[^.]*$/, '');
}

function fileAround(target: ExportTarget, page?: (rows: number) => Promise<void>): RunAround {
  let written: { readonly index: number; readonly rows: number } | undefined;
  return {
    before: () => Promise.resolve(),
    event: (event) => {
      if (event.kind === 'start') return { ...event, changesCatalog: false };
      if (event.kind === 'error') {
        // A file that cannot be written is no failure to read a data file, which the session's advice would suggest.
        const failure = fileWriteFailure(event.message, target.path) ?? sheetLimitFailure(event.message);
        return failure ? { ...event, message: failure } : event;
      }
      if (event.kind !== 'message' || event.rowsAffected === undefined) return event;
      const { index, elapsedMs, rowsAffected } = event;
      written = { index, rows: rowsAffected };
      return {
        kind: 'message',
        index,
        text: `${groupedPlural(rowsAffected, 'row')} written to ${shownPath(target)}.`,
        elapsedMs,
      };
    },
    restore: () => Promise.resolve(true),
    // The page around the table of an HTML file, once DuckDB has written the table.
    report: async () => {
      if (!page || !written) return [];
      try {
        await page(written.rows);
        return [];
      } catch (error) {
        return [
          {
            kind: 'error',
            index: written.index,
            message: `Cannot write the page around the table: ${messageOf(error)}`,
          },
        ];
      }
    },
    dispose: () => Promise.resolve(),
  };
}

/** The columns from the rows of `DESCRIBE`: the name, then the type. */
function boundColumns(rows: readonly (readonly unknown[])[]): BoundColumn[] {
  return rows.map(([name, type]) => ({ name: String(name), type: String(type) }));
}
