import { STOP_EXTENSIONS } from '../data/attach';
import type { DataAccess } from '../data/types';
import { DEFAULT_MAX_ROWS } from '../data/settings';
import { openLakeSession } from '../data/open-lake';
import { loadEngine } from '../duckdb/engine';
import { extensionFailure, scrubbed } from '../duckdb/messages';
import { AantjeError } from '../errors';
import { translateSqlError } from './errors';
import { LiveSession } from './session';
import type { SqlSession } from './session';

/** What a session of a connection of an optional module opens with (#185): its statements instead of a lake. */
export interface ModuleSessionOptions {
  /**
   * The `LOAD` of the module's extensions, run first. The session then switches the installation and the autoload of
   * known extensions off, as a lake's session does, before `statements` run: neither a path or secret of the settings nor
   * a statement of a user makes DuckDB download or load an extension by itself.
   */
  readonly extensions?: readonly string[];
  /** What a failed `LOAD` tells the user to do, where aantje does not download the extension by itself (#369). */
  readonly extensionAdvice?: string;
  /**
   * The words for a refusal of a store that the statements attach, when its keys are not the machine's S3 settings: where
   * they are changed (#399). They are used for a failed open as well.
   */
  readonly refusedText?: string;
  /** Run in order once the extensions are loaded: the secrets, the attach, `USE`. */
  readonly statements: readonly string[];
  /** Masked in everything the session reports, from the start. */
  readonly secrets?: readonly string[];
  /** The catalogs that the statements attach, by their alias: every write of the session goes there. */
  readonly catalogs: readonly string[];
  readonly extensionDirectory?: string;
  readonly log?: DataAccess['log'];
  readonly maxRows?: number;
  readonly signal?: AbortSignal;
}

/**
 * The session of a connection of an optional module, such as a catalog of its own: an in-memory DuckDB with no
 * lake, which runs the statements of the module once it is open. It is always writable: there is no catalog file to lock,
 * and the systems behind the catalogs decide what may be written. A run never asks for a commit message.
 */
export async function openModuleSession(options: ModuleSessionOptions): Promise<SqlSession> {
  const engine = await loadEngine();
  const secrets = [...(options.secrets ?? [])];
  return openLakeSession({
    engine,
    access: {
      ...(options.extensionDirectory === undefined ? {} : { extensionDirectory: options.extensionDirectory }),
      ...(options.log === undefined ? {} : { log: options.log }),
    },
    signal: options.signal,
    setup: [...(options.extensions ?? []), ...STOP_EXTENSIONS, ...options.statements],
    cancelledText: 'Opening the SQL session was cancelled.',
    activity: 'Opening the SQL session',
    use: ({ instance, connection, parser, temporary }) =>
      new LiveSession({
        engine,
        mode: 'read-write',
        maxRows: options.maxRows ?? DEFAULT_MAX_ROWS,
        instance,
        connection,
        parser,
        temporary,
        secrets,
        moduleCatalogs: options.catalogs,
        refusedText: options.refusedText,
      }),
    fail: (cause, phase) =>
      phase === 'extension'
        ? extensionFailure(
            'A DuckDB extension of the session',
            scrubbed(cause, secrets).line,
            {},
            options.extensionAdvice,
          )
        : new AantjeError(
            'CONNECTION_FAILED',
            `Cannot open the SQL session: ${openText(cause, secrets, options)}`,
            {
              cause: new Error(scrubbed(cause, secrets).line),
            },
          ),
  });
}

/** What a failed open says: the engine's line, or where the keys are changed when the store refused them. */
function openText(cause: unknown, secrets: readonly string[], { refusedText }: ModuleSessionOptions): string {
  const { text, line } = scrubbed(cause, secrets);
  if (refusedText === undefined) return line;
  const translated = translateSqlError(text, { mode: 'read-write', refusedText });
  return translated.code === 'AUTH_FAILED' ? translated.message : line;
}
