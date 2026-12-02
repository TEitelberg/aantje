// The stand-in of the optional modules among the types of script parameters (#177): they add none. A module that turns the
// value of a parameter into SQL by a service (a text into the vector that a model makes of it) adds a type of its own.

/** A type of parameter that a module adds: the name in the header, `-- param: name | <name> | default`. */
export interface ModuleParameterType {
  /** The word of the header; lower case letters, digits and underscores, and not a type of aantje. */
  readonly name: string;
  /** Why a value cannot be used, or undefined when it can; checked while typing and before the run. */
  readonly valueProblem?: (value: string) => string | undefined;
  /**
   * The SQL text that replaces `{{name}}` for a value. It may take time and may fail: a failure stops the run before its
   * first statement and its message is shown. It is never given a value that `valueProblem` refuses.
   */
  readonly sqlText: (value: string, signal: AbortSignal) => Promise<string>;
}

export const parameterTypes: readonly ModuleParameterType[] = [];
