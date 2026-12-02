export function moduleFolders(env?: Record<string, string | undefined>, root?: string): string[];
export function moduleFiles(root: string, folders: readonly string[], name: string): string[];
export function combinedSource(root: string, name: string, files: readonly string[]): string;
export function esbuildOptional(root: string, folders: readonly string[]): unknown[];
export function viteOptional(root: string, folders: readonly string[]): unknown[];
export function mergeManifest<T extends { contributes: Record<string, unknown> }>(
  manifest: T,
  fragment: unknown,
): T;
export function clashes(
  manifest: { contributes: Record<string, unknown> },
  fragments: readonly unknown[],
): string[];
export function mergedManifestText(root: string, folders: readonly string[]): string;
