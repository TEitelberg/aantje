import type { ConnectionProfile } from '../connections/profile';
import { userMessageOf } from '../errors';
import type { Logger } from '../log';
import { connectionOf } from '../optional/context';
import type { OptionalTree } from '../optional/tree';
import { messageNode } from './nodes';
import type { TreeNode } from './refs';

/**
 * The levels that the optional modules show in the explorer: their folders below a lake (#173), and the levels below the
 * roots of their connections of their own (#185), with the parents of those for reveal. A module that fails shows a
 * message or nothing, never fewer levels of the lake.
 */
export class ModuleLevels {
  private readonly parents = new Map<string, TreeNode>();

  constructor(
    private readonly optional: OptionalTree,
    private readonly logger: Logger,
  ) {}

  /** The roots of the connections of the modules, after those of the lakes. */
  roots(): readonly TreeNode[] {
    return this.optional.roots?.() ?? [];
  }

  /** The node a level below a module root was read from. */
  parent(node: TreeNode): TreeNode | undefined {
    return this.parents.get(node.id);
  }

  /** The roots are asked again: what was read below them is forgotten. */
  clear(): void {
    this.parents.clear();
  }

  /** The levels below a node of a connection of a module of its own; a failure is a message in their place. */
  async children(node: TreeNode): Promise<TreeNode[]> {
    const root = this.roots().find((candidate) => candidate.ref.connectionId === node.ref.connectionId);
    const connection = {
      id: node.ref.connectionId,
      name: root?.label ?? node.label,
      kind: 'module' as const,
    };
    try {
      const children = [...(await this.optional.children(node, connection))];
      for (const child of children) this.parents.set(child.id, node);
      return children;
    } catch (error) {
      this.logger.error(`The levels of "${connection.name}" could not be read.`, error);
      return [messageNode(node, userMessageOf(error), 'error')];
    }
  }

  /**
   * The module that made the node sets its look anew from what it knows now; true when the node changed. A module that
   * fails changes nothing.
   */
  restyle(node: TreeNode): boolean {
    if (node.ref.kind !== 'module') return false;
    try {
      return this.optional.restyle?.(node) === true;
    } catch (error) {
      this.logger.error(`An optional module could not show the state of "${node.label}".`, error);
      return false;
    }
  }

  /** The folders of the modules below the node of a lake; a module that fails shows nothing. */
  async folders(node: TreeNode, profile: ConnectionProfile): Promise<TreeNode[]> {
    try {
      return [...(await this.optional.folders(node, connectionOf(profile)))];
    } catch (error) {
      this.logger.error(`The optional modules could not give their levels of "${profile.name}".`, error);
      return [];
    }
  }
}
