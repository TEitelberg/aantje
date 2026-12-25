import * as vscode from 'vscode';
import { catalogAt } from '../actions';
import { foldIdentifier } from '../catalog/ddl';
import { globalValue } from '../catalog/model';
import type { CatalogReader, SchemaInfo, SnapshotId, TableInfo } from '../catalog/model';
import { showConnectFirst } from '../command.vscode';
import type { Register } from '../command.vscode';
import { SOURCE_ALIAS } from '../data-compare/commands.vscode';
import type { DataActions } from '../data/commands.vscode';
import type { Tokenize } from '../ddl-script/check';
import { readCreatedTable } from '../ddl-script/read';
import type { SqlTokenizer } from '../dependencies/parser';
import { pickerLabel } from '../messages';
import { pickOne } from '../pick.vscode';
import { cancellable } from '../progress.vscode';
import type { Side } from '../schema-compare/tables';
import type { CatalogTree } from '../tree/model';
import type { TreeNode } from '../tree/refs';
import { plainSourceProblem } from '../plain/attach';
import { copyTableScript } from './script';
import type { CopiedRelation, CopyMode } from './script';

export interface CopyEnv {
  readonly tree: Pick<CatalogTree, 'state' | 'reader'>;
  /** Opens the script in a new SQL document of the target, which attaches the source; runs nothing. */
  readonly actions: Pick<DataActions, 'openSql'>;
  readonly register: Register;
  /** Tokenizes the statements of the script that copy catalog text; it runs nothing. */
  readonly parser: SqlTokenizer;
}

const COMMAND = 'aantje.copyToConnection';

/** The alias of a lake that a DuckDB document without DuckLake writes to (#512). */
const TARGET_ALIAS = 'target_lake';

/** The alias of the source in the document of the target: a lake, or the file of a DuckDB database without DuckLake. */
const sourceAlias = (plain: unknown): string => (plain === undefined ? SOURCE_ALIAS : 'source_db');
const GOAL = 'copy a table to a connection';

/** The table or view of the node, in the schema and connection it belongs to. */
interface Source {
  readonly connectionId: string;
  readonly schema: SchemaInfo;
  readonly name: string;
  readonly relation: { readonly kind: 'table'; readonly table: TableInfo } | { readonly kind: 'view' };
}

function sourceOf(node: TreeNode | undefined): Source | undefined {
  const ref = node?.ref;
  if (ref?.kind !== 'table' && ref?.kind !== 'view') return undefined;
  const { connectionId, schema } = ref;
  return ref.kind === 'table'
    ? { connectionId, schema, name: ref.table.name, relation: { kind: 'table', table: ref.table } }
    : { connectionId, schema, name: ref.view.name, relation: { kind: 'view' } };
}

/** Where the rows go: the schema (`newSchema` when the script creates it) and the name of the table. */
interface Place {
  readonly schema: string;
  readonly name: string;
  readonly newSchema: boolean;
}

const MODES: readonly (vscode.QuickPickItem & { readonly value: CopyMode })[] = [
  { label: 'New Table', description: 'Creates the table, then copies the rows into it', value: 'new' },
  {
    label: 'Replace',
    description: 'Creates a table of the target again, its DROP a comment to remove first',
    value: 'replace',
  },
  { label: 'Append', description: 'Inserts the rows into a table of the target', value: 'append' },
];

async function pickTarget(sides: readonly Side[], sourceId: string): Promise<Side | undefined> {
  const items = sides.map((side) => ({
    label: pickerLabel(side.connectionName),
    description: side.connectionId === sourceId ? 'this connection' : undefined,
    side,
  }));
  const picked = await pickOne(items, {
    title: 'Copy to Connection: target',
    placeholder: 'The connected connection that gets the table',
    active: items.filter(({ side }) => side.connectionId !== sourceId).slice(0, 1),
  });
  return picked?.side;
}

/** The schema of the target; for a new table also the schema of the source when the target has none of its name. */
async function pickSchema(
  schemas: readonly SchemaInfo[],
  mode: CopyMode,
  proposed: string,
): Promise<{ readonly name: string; readonly id?: number } | undefined> {
  const same = schemas.find((schema) => foldIdentifier(schema.name) === foldIdentifier(proposed));
  const items = [
    ...schemas.map((schema) => ({ label: pickerLabel(schema.name), description: undefined, schema })),
    ...(same || mode !== 'new'
      ? []
      : [{ label: pickerLabel(proposed), description: 'new schema', schema: { name: proposed } }]),
  ];
  const picked = await pickOne(items, {
    title: 'Copy to Connection: schema',
    placeholder: 'The schema of the target that gets the table',
    active: items
      .filter(({ schema }) => foldIdentifier(schema.name) === foldIdentifier(proposed))
      .slice(0, 1),
  });
  return picked?.schema;
}

/** The name of the new table, the source's proposed; a table or view of that name in the schema is refused. */
function askName(proposed: string, taken: readonly string[]): Thenable<string | undefined> {
  const names = new Set(taken.map(foldIdentifier));
  return vscode.window.showInputBox({
    title: 'Copy to Connection: name',
    prompt: 'The name of the new table in the target',
    value: proposed,
    ignoreFocusOut: true,
    validateInput: (value) => {
      if (value.trim() === '') return 'Enter the name of the new table.';
      return names.has(foldIdentifier(value.trim()))
        ? 'The schema has a table or view of this name: choose another name, or Replace or Append.'
        : undefined;
    },
  });
}

/** The table that Replace or Append writes to, the one of the source's name proposed; undefined when none or cancelled. */
async function pickTable(
  tables: readonly TableInfo[],
  mode: CopyMode,
  proposed: string,
): Promise<string | undefined> {
  if (tables.length === 0) {
    void vscode.window.showInformationMessage(
      `The schema has no table to ${mode === 'append' ? 'append to' : 'replace'}. Choose New Table.`,
    );
    return undefined;
  }
  const items = tables.map((table) => ({ label: pickerLabel(table.name), table }));
  const picked = await pickOne(items, {
    title: `Copy to Connection: table to ${mode === 'append' ? 'append to' : 'replace'}`,
    placeholder: 'A table of the target schema',
    active: items.filter(({ table }) => foldIdentifier(table.name) === foldIdentifier(proposed)),
  });
  return picked?.table.name;
}

/** The schema and the name in the target, read at its newest snapshot, which the script writes to. */
async function pickPlace(
  reader: CatalogReader,
  latest: SnapshotId,
  mode: CopyMode,
  source: Source,
): Promise<Place | undefined> {
  const schema = await pickSchema(await reader.schemas(latest), mode, source.schema.name);
  if (!schema) return undefined;
  const { id } = schema;
  const tables = id === undefined ? [] : await reader.tables(id, latest);
  if (mode !== 'new') {
    const name = await pickTable(tables, mode, source.name);
    return name === undefined ? undefined : { schema: schema.name, name, newSchema: false };
  }
  const views = id === undefined ? [] : await reader.views(id, latest);
  const name = await askName(
    source.name,
    [...tables, ...views].map((relation) => relation.name),
  );
  return name === undefined
    ? undefined
    : { schema: schema.name, name: name.trim(), newSchema: id === undefined };
}

async function copiedRelation(
  reader: CatalogReader,
  snapshot: SnapshotId,
  source: Source,
): Promise<CopiedRelation> {
  if (source.relation.kind === 'view') return { kind: 'view' };
  const { table } = source.relation;
  const head = { id: table.id, schemaName: source.schema.name, name: table.name, comment: table.comment };
  const created = await readCreatedTable(reader, snapshot, head, reader.metadata());
  return { kind: 'table', table: created, sizeBytes: table.stats.sizeBytes };
}

async function copyToConnection(
  env: CopyEnv,
  sides: readonly Side[],
  tokenize: Tokenize,
  node: TreeNode | undefined,
): Promise<void> {
  const source = sourceOf(node);
  if (!source) return;
  const { reader, snapshot } = catalogAt(env.tree, source.connectionId, GOAL);
  const from = sides.find((side) => side.connectionId === source.connectionId);
  const target = from && (await pickTarget(sides, source.connectionId));
  const mode =
    target &&
    (await pickOne(MODES, {
      title: 'Copy to Connection: mode',
      placeholder: 'How the rows go into the target',
    }));
  if (!from || !target || !mode) return;
  const other = target.connectionId !== source.connectionId;
  const plainSource = env.tree.state(source.connectionId).plain;
  // A DuckDB database without DuckLake is read in its own database: another one can attach only its file, read-only.
  const problem =
    other && target.plain && plainSource
      ? plainSourceProblem(from.connectionName, {
          inMemory: plainSource.inMemory,
          heldWritable: !plainSource.readOnly,
        })
      : undefined;
  if (problem !== undefined) {
    void vscode.window.showWarningMessage(problem);
    return;
  }
  const into = catalogAt(env.tree, target.connectionId, GOAL, target.connectionName).reader;
  const latest = env.tree.state(target.connectionId).latestSnapshot ?? target.snapshot;
  const place = await pickPlace(into, latest, mode.value, source);
  if (!place) return;
  // No session of a lake can open a DuckDB database without DuckLake: the document of such a source has the lake attached
  // read/write instead (#512).
  const onSource = other && plainSource !== undefined && !target.plain;
  const { script, dataPath } = await cancellable('Writing the copy script...', async () => ({
    script: await copyTableScript(
      {
        source: {
          connectionName: from.connectionName,
          schema: source.schema.name,
          name: source.name,
          snapshot: plainSource ? undefined : snapshot,
          relation: await copiedRelation(reader, snapshot, source),
        },
        target: {
          connectionName: target.connectionName,
          ...place,
          lake: !target.plain,
          ...(onSource ? { alias: TARGET_ALIAS } : {}),
        },
        mode: mode.value,
        sourceAlias: onSource ? plainSource.catalog : other ? sourceAlias(plainSource) : undefined,
      },
      tokenize,
    ),
    dataPath: globalValue(await (onSource ? into : reader).metadata(), 'data_path'),
  }));
  if (onSource) {
    await env.actions.openSql(source.connectionId, script, {
      connectionId: target.connectionId,
      alias: TARGET_ALIAS,
      dataPath,
      writable: true,
    });
    return;
  }
  await env.actions.openSql(
    target.connectionId,
    script,
    other ? { connectionId: source.connectionId, alias: sourceAlias(plainSource), dataPath } : undefined,
  );
}

/**
 * Copy to Connection... on a table or view: the script that copies it, at the snapshot the tree shows, into a table of
 * a connected connection, in a document of the target that attaches the source read-only. `sides` are the connected
 * connections, the active one first.
 */
export function registerCopyToConnection(env: CopyEnv, sides: () => readonly Side[]): vscode.Disposable[] {
  const tokenize: Tokenize = (text) => env.parser.tokenize(text);
  return [
    env.register(COMMAND, async (node) => {
      const connected = sides();
      if (connected.length === 0) {
        showConnectFirst(GOAL);
        return;
      }
      await copyToConnection(env, connected, tokenize, node);
    }),
  ];
}
