import type * as vscode from 'vscode';
import type { Register } from '../command.vscode';
import type { SqlTokenizer } from '../dependencies/parser';
import type { SecretsPort } from '../connections/ports';
import type { SessionContext } from './context';
import type { ConnectionStore } from '../connections/store';
import type { DataAccessFactory } from '../data/resolve';
import type { ResultsRunState } from '../grid/results-model';
import type { Logger } from '../log';
import type { QueryEditors } from '../sql/editor';
import type { SessionAddOn } from '../sql/editor-session';
import type { ForeignCatalog } from '../sql/catalog';
import type { MoreFunctions } from '../sql/vocabulary';
import type { CatalogTree } from '../tree/model';
import type { TreeNode } from '../tree/refs';

// The seam of the optional module (#164): what the rest of aantje knows of a module that a build may or may not carry.
// `src/optional/*.ts` are the stand-ins that every build has; a build that carries the module (OPTIONAL_MODULE, see
// scripts/optional-module.mjs) replaces each of them by the file of the same name in the folder `optional` of the
// module. The shared code imports the stand-ins only and says nothing of the module.

/** What the module gives the SQL editors and the language service once it is created. */
export interface OptionalService {
  /**
   * What the module adds to a session once it is open, as add-ons of its own: none while it is off, or for a connection
   * or a place it has nothing for (`context`). A build with several modules applies the add-ons of all of them one by
   * one, so that the failure of one ends only its own.
   */
  readonly addOns: (context: SessionContext) => Promise<readonly SessionAddOn[]>;
  /** Functions of an extension that the language service reads in an engine of its own; nothing while it is off. */
  readonly functions: () => Promise<MoreFunctions | undefined>;
  /** The catalogs that the module attaches to the sessions of a connection besides the lake, for completion. */
  readonly catalogs?: (connectionId: string) => Promise<readonly ForeignCatalog[]>;
}

/** What the module needs of the extension to register its commands. */
export interface OptionalCommandsEnv {
  readonly register: Register;
  readonly logger: Logger;
  readonly editors: QueryEditors;
  /** The extension's folder. */
  readonly uri: vscode.Uri;
  readonly catalogTree: Pick<CatalogTree, 'reader' | 'state' | 'children' | 'roots'>;
  readonly store: Pick<ConnectionStore, 'get' | 'list'>;
  readonly dataAccess: DataAccessFactory;
  /** DuckDB's tokens of a text; nothing is run. */
  readonly parser: SqlTokenizer;
  /** The explorer, to select and show a node that its levels gave (CatalogTree.children), and to warn once it is seen. */
  readonly view: Pick<vscode.TreeView<TreeNode>, 'reveal' | 'visible' | 'onDidChangeVisibility'>;
}

/** The part of the module that runs in the extension host. */
export interface OptionalHost {
  create(secrets: SecretsPort, registerSecret: (value: string) => void, logger: Logger): OptionalService;
  /** Registers the commands of the module; `create` came first. */
  register(env: OptionalCommandsEnv): vscode.Disposable[];
  /** The module's button of the results page was pressed: `id` names it, `state` is the extension's state of the run. */
  resultAction(id: string, key: string, state: ResultsRunState | undefined): void;
}
