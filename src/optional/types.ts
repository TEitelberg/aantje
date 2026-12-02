import type { ResultsRunState } from '../grid/results-model';

// What a build with an optional module and a build without it share (#164): see types.vscode.ts for the extension host.

/** In the words of a `ModuleStatement` (`sql.ts`): a string literal, such as the path of a dataset. */
export const STRING_SLOT = '<string>';
/** In the words of a `ModuleStatement`: a name of one to three unquoted parts, such as `t`, `main.t` or `vec.main.t`. */
export const NAME_SLOT = '<name>';

/** A button of the results page that the module offers after a run. */
export interface ResultAction {
  readonly id: string;
  readonly label: string;
  readonly title: string;
  /** Whether the ended run of the results page earns the button. */
  readonly offered: (run: ResultsRunState) => boolean;
}
