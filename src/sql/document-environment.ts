// The environment of a single document (#511): a label and a colour that a SQL document carries on its tab and in the
// status bar, set for that document alone, with or without a connection. It wins over the environment of the
// connection; `null` marks a document as having none even when its connection has one. Pure, no VS Code API.
import { isEnvironmentColor, validateEnvironmentLabel } from '../connections/environment';
import type { ConnectionEnvironment } from '../connections/environment';

/** A document's own environment, or `null` for none whatever its connection says. */
export type DocumentEnvironment = ConnectionEnvironment | null;

/** The key of the workspace state that keeps the environments of the documents that are files. */
export const DOCUMENT_ENVIRONMENTS_KEY = 'aantje.documentEnvironments';

/** The part of a VS Code memento that the store needs. */
export interface DocumentMemento {
  get(key: string): unknown;
  update(key: string, value: unknown): PromiseLike<void>;
}

// An untitled document lives only in this window, and VS Code gives the next one the same name: kept in memory only.
const isUntitled = (key: string): boolean => key.startsWith('untitled:');

/** The stored value as an environment of a document; undefined for anything that is not one (a setting edited by hand). */
function parsed(value: unknown): DocumentEnvironment | undefined {
  if (value === null) return null;
  if (typeof value !== 'object') return undefined;
  const { label, color } = value as { label?: unknown; color?: unknown };
  if (typeof label !== 'string' || label.trim() === '' || validateEnvironmentLabel(label) !== undefined) {
    return undefined;
  }
  return { label: label.trim(), ...(isEnvironmentColor(color) ? { color } : {}) };
}

/** The environments that documents were given one by one, by the key of the document (its URI). */
export class DocumentEnvironments {
  private readonly untitled = new Map<string, DocumentEnvironment>();
  private readonly listeners = new Set<(key: string) => void>();

  constructor(private readonly state: DocumentMemento) {}

  /** The document's own environment; undefined while it follows its connection. */
  of(key: string): DocumentEnvironment | undefined {
    if (isUntitled(key)) return this.untitled.get(key);
    return parsed(this.stored()[key]);
  }

  /** Gives the document its own environment (`null`: none), or back to that of its connection (undefined). */
  async set(key: string, environment: DocumentEnvironment | undefined): Promise<void> {
    if (isUntitled(key)) {
      if (environment === undefined) this.untitled.delete(key);
      else this.untitled.set(key, environment);
    } else {
      const { [key]: _old, ...others } = this.stored();
      await this.state.update(
        DOCUMENT_ENVIRONMENTS_KEY,
        environment === undefined ? others : { ...others, [key]: environment },
      );
    }
    this.fire(key);
  }

  /** A closed untitled document is gone: its environment goes with it. A file keeps its own. */
  closed(key: string): void {
    if (isUntitled(key) && this.untitled.delete(key)) this.fire(key);
  }

  /** A renamed or moved file takes its environment along. */
  async moved(from: string, to: string): Promise<void> {
    const own = this.of(from);
    if (own === undefined) return;
    await this.set(from, undefined);
    await this.set(to, own);
  }

  /** The listener gets the key of each document whose own environment changed. */
  onDidChange(listener: (key: string) => void): { dispose(): void } {
    this.listeners.add(listener);
    return { dispose: () => void this.listeners.delete(listener) };
  }

  private stored(): Readonly<Record<string, unknown>> {
    const value = this.state.get(DOCUMENT_ENVIRONMENTS_KEY);
    return typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : {};
  }

  private fire(key: string): void {
    for (const listener of [...this.listeners]) listener(key);
  }
}

/** What a document shows: its own environment when it has one (`null`: none), else that of its connection. */
export function effectiveEnvironment(
  own: DocumentEnvironment | undefined,
  connection: ConnectionEnvironment | undefined,
): ConnectionEnvironment | undefined {
  return own === undefined ? connection : (own ?? undefined);
}
