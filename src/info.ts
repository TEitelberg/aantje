// What Info shows: the version of aantje, of the DuckDB engine it carries and the platform of the package, and in a build
// that carries optional modules their names. Copy puts the same lines on the clipboard, for a bug report.

export interface InfoFacts {
  /** The version of aantje. */
  readonly version: string;
  /** The version of the DuckDB engine as DuckDB names it (`v2.0.1`); undefined when the native engine does not load. */
  readonly duckdb: string | undefined;
  /** The platform of the package as its name has it (`linux-arm64`). */
  readonly platform: string;
  /** The names of the optional modules of the build; none in the public build. */
  readonly modules: readonly string[];
}

/** The lines of Info, one fact each; the line of the modules only when the build carries one. */
export function infoLines(facts: InfoFacts): string[] {
  return [
    `Version: ${facts.version}`,
    `DuckDB: ${facts.duckdb ?? 'not loaded on this platform'}`,
    `Platform: ${facts.platform}`,
    ...(facts.modules.length === 0 ? [] : [`Modules: ${facts.modules.join(', ')}`]),
  ];
}
