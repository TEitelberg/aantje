import * as vscode from 'vscode';
import { qualifiedName } from '../catalog/ddl';
import { registerGuarded } from '../command.vscode';
import type { Logger } from '../log';
import { pickerLabel } from '../messages';
import { pickOne } from '../pick.vscode';
import { cancellable } from '../progress.vscode';
import type { QueryEditors } from './editor';
import {
  nameProblem,
  RELATIONS_QUERY,
  relationsOf,
  resultTableScript,
  SCHEMAS_QUERY,
  schemasOf,
} from './result-table';
import type { ResultTableMode, SessionRelation, SessionSchema } from './result-table';

/** What the result of the context menu of a results page is: its editor and the statement, which only reads. */
export interface ReadingStatement {
  readonly key: string;
  readonly sql: string;
}

interface ResultTableEnv {
  readonly editors: Pick<QueryEditors, 'quiet' | 'connectionOf'>;
  /** The statement of the result set that the context of the menu names; undefined unless it only reads. */
  readonly readingStatement: (context: unknown) => ReadingStatement | undefined;
  /** Opens the text in a new SQL document bound to the connection; runs nothing. */
  readonly open: (text: string, connectionId: string) => Promise<void>;
  readonly logger: Logger;
}

/** The schemas and the tables and views of the catalog that the session of the editor uses. */
async function readNames(
  editors: ResultTableEnv['editors'],
  key: string,
): Promise<{ schemas: SessionSchema[]; relations: SessionRelation[] }> {
  return cancellable('Reading the schemas of the session...', (signal) =>
    editors.quiet(
      key,
      async (run) => ({
        schemas: schemasOf((await run(SCHEMAS_QUERY)).rows),
        relations: relationsOf((await run(RELATIONS_QUERY)).rows),
      }),
      { signal },
    ),
  );
}

/** The schema and the name of the new table; undefined when cancelled. */
async function askNewTable(
  schemas: readonly SessionSchema[],
  relations: readonly SessionRelation[],
): Promise<{ schema: string; name: string } | undefined> {
  const items = schemas.map((schema) => ({ label: pickerLabel(schema.name), schema }));
  const picked = await pickOne(items, {
    title: 'Save Result as Table',
    placeholder: 'The schema of the new table',
    active: items.filter(({ schema }) => schema.current),
  });
  if (!picked) return undefined;
  const schema = picked.schema.name;
  const name = await vscode.window.showInputBox({
    title: `Save Result as Table in ${pickerLabel(schema)}`,
    prompt: 'The name of the new table; the document creates it with the rows of the statement.',
    ignoreFocusOut: true,
    validateInput: (value) => nameProblem(value.trim(), schema, relations),
  });
  return name === undefined ? undefined : { schema, name: name.trim() };
}

/** The table that gets the rows; undefined when cancelled. */
async function askTable(relations: readonly SessionRelation[]): Promise<SessionRelation | undefined> {
  const tables = relations.filter(({ kind }) => kind === 'table');
  if (tables.length === 0) {
    void vscode.window.showInformationMessage(
      'The catalog of this session has no table to append to. Save Result as Table... creates one.',
    );
    return undefined;
  }
  const picked = await pickOne(
    tables.map((table) => ({ label: pickerLabel(qualifiedName(table.schema, table.name)), table })),
    { title: 'Append to Table', placeholder: 'The table that gets the rows of the statement' },
  );
  return picked?.table;
}

async function saveResult(env: ResultTableEnv, context: unknown, mode: ResultTableMode): Promise<void> {
  const statement = env.readingStatement(context);
  const connectionId = statement && env.editors.connectionOf(statement.key);
  if (!statement || !connectionId) {
    void vscode.window.showInformationMessage(
      'Only the result of a statement that only reads can be saved as a table. Run it again, then try once more.',
    );
    return;
  }
  const { schemas, relations } = await readNames(env.editors, statement.key);
  const target = mode === 'create' ? await askNewTable(schemas, relations) : await askTable(relations);
  if (!target) return;
  await env.open(resultTableScript(mode, target.schema, target.name, statement.sql), connectionId);
}

/** Save Result as Table... and Append to Table... of the context menu of a result set of the results panel. */
export function registerResultTable(env: ResultTableEnv): vscode.Disposable[] {
  return [
    registerGuarded(env.logger, 'aantje.saveResultAsTable', (context) => saveResult(env, context, 'create')),
    registerGuarded(env.logger, 'aantje.appendResultToTable', (context) =>
      saveResult(env, context, 'append'),
    ),
  ];
}
