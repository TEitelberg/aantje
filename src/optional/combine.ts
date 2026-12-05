import type { ModuleConnection, OptionalConnections } from './connections';
import type { OptionalMcp } from './mcp';
import type { OptionalTree } from './tree';

// What a build with several optional modules puts together of the parts that need no VS Code (#173); the host is
// combine.vscode.ts.

/**
 * One tree of the trees of the modules, in the order of the modules. The folders are the folders of all of them; a node
 * of the kind `module` is read by the module that it names, which is the one that made it.
 */
export function combineTrees(trees: readonly (OptionalTree | undefined)[]): OptionalTree {
  const own = trees.filter((tree): tree is OptionalTree => tree !== undefined);
  return {
    folders: async (parent, connection) =>
      (await Promise.all(own.map((tree) => tree.folders(parent, connection)))).flat(),
    roots: () => own.flatMap((tree) => tree.roots?.() ?? []),
    // A module answers only for its own nodes, so asking all of them costs nothing and keeps the modules apart.
    children: async (node, connection) =>
      (await Promise.all(own.map((tree) => tree.children(node, connection)))).flat(),
    onDidChange: (listener) => {
      const disposables = own.map((tree) => tree.onDidChange(listener));
      return { dispose: () => disposables.forEach((disposable) => disposable.dispose()) };
    },
    // The lines of all modules, one after the other; a table is linked when any module has a line for it.
    tableLine: (connectionId, schema, table) => {
      const lines = own
        .map((tree) => tree.tableLine?.(connectionId, schema, table))
        .filter((line): line is string => line !== undefined);
      return lines.length === 0 ? undefined : lines.join('\n\n');
    },
    // The marks of all modules, in the order of the modules.
    tableMarks: (connectionId, schema, table) =>
      own.flatMap((tree) => tree.tableMarks?.(connectionId, schema, table) ?? []),
    // A table stands out when any module says so; a node is restyled by the module that made it, the others leave it.
    tableWarns: (connectionId, schema, table) =>
      own.some((tree) => tree.tableWarns?.(connectionId, schema, table) === true),
    restyle: (node) => own.map((tree) => tree.restyle?.(node) === true).includes(true),
    onDidChangeTables: (listener) => {
      const disposables = own.map((tree) => tree.onDidChangeTables?.(listener));
      return { dispose: () => disposables.forEach((disposable) => disposable?.dispose()) };
    },
  };
}

/** The tools of several modules: all are registered, in the order of the modules, and their notes follow each other. */
export function combineMcp(all: readonly (OptionalMcp | undefined)[]): OptionalMcp {
  const own = all.filter((mcp): mcp is OptionalMcp => mcp !== undefined);
  return {
    instructions: (env) =>
      own
        .map((mcp) => mcp.instructions(env))
        .filter((text) => text !== '')
        .join('\n\n'),
    register: (server, env) => own.forEach((mcp) => mcp.register(server, env)),
  };
}

/** The connections of several modules: all of them, in the order of the modules; a session opens in the module that has it. */
export function combineConnections(all: readonly (OptionalConnections | undefined)[]): OptionalConnections {
  const own = all.filter((connections): connections is OptionalConnections => connections !== undefined);
  const ownerOf = (id: string): OptionalConnections | undefined =>
    own.find((connections) =>
      connections.list().some((connection: ModuleConnection) => connection.id === id),
    );
  return {
    list: () => own.flatMap((connections) => connections.list()),
    reservedIds: () => own.flatMap((connections) => connections.reservedIds()),
    openSession: (id, place, signal) =>
      ownerOf(id)?.openSession(id, place, signal) ??
      Promise.reject(new Error('The connection does not exist (any more).')),
    onDidChange: (listener) => {
      const disposables = own.map((connections) => connections.onDidChange(listener));
      return { dispose: () => disposables.forEach((disposable) => disposable.dispose()) };
    },
  };
}
