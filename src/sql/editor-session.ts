import type { ConnectionProfile } from '../connections/profile';
import type { DataAccessFactory } from '../data/resolve';
import type { SessionAttachment } from './editor';
import type { ModuleRefusal } from './errors';
import { openSqlSession } from './session';
import type { SessionMode, SqlEvent, SqlSession } from './session';

/**
 * What an optional module adds to a SQL editor session once it is open, (#149): statements that may
 * fail without failing the session, and the secrets they hand over, which the session masks from the start.
 */
export interface SessionAddOn {
  readonly statements: readonly string[];
  readonly secrets: readonly string[];
  /**
   * The catalogs that its statements attach, by the alias they have in SQL (#175): a statement that writes only there asks
   * for no commit message and is no change of the lake.
   */
  readonly catalogs?: readonly string[];
  /**
   * How the module words a refusal of the storage that comes from its own data, in the statements of the session (#381);
   * one add-on of a module sets it, and the first one that does counts.
   */
  readonly refusal?: ModuleRefusal;
  /** A statement failed (the message is masked): the session goes on without the rest of them. */
  failed(message: string): void;
  /** Every statement ran: the session has what the add-on adds. */
  attached?(): void;
}

/**
 * The session of a SQL document: its connection at the newest snapshot, and the connection it attaches as well (the
 * source of Script as Update of Data Compare), read-only under its alias, its storage secret limited to its data path.
 * Once it is open it gets what the optional modules add (`addOns`), each add-on on its own.
 */
export async function openEditorSession(
  dataAccess: DataAccessFactory,
  profile: ConnectionProfile,
  mode: SessionMode,
  signal: AbortSignal,
  attach?: SessionAttachment & { readonly profile: ConnectionProfile },
  addOns: readonly SessionAddOn[] = [],
): Promise<SqlSession> {
  const session = await openSqlSession({
    access: await dataAccess(profile, undefined),
    mode,
    signal,
    ...addOnSecrets(addOns),
    ...addOnRefusal(addOns),
    moduleCatalogs: addOns.flatMap((addOn) => addOn.catalogs ?? []),
    also:
      attach === undefined
        ? []
        : [
            {
              access: await dataAccess(attach.profile, undefined),
              alias: attach.alias,
              scope: attach.dataPath,
              atSnapshot: false,
            },
          ],
  });
  await applyAddOns(session, addOns);
  return session;
}

/** The refusal wording of the add-ons, for the session; nothing without one. */
export function addOnRefusal(addOns: readonly SessionAddOn[]): { readonly moduleRefusal?: ModuleRefusal } {
  const refusal = addOns.find((addOn) => addOn.refusal !== undefined)?.refusal;
  return refusal === undefined ? {} : { moduleRefusal: refusal };
}

/** The secrets of the add-ons, for the session to mask from the start; nothing without add-ons. */
export function addOnSecrets(addOns: readonly SessionAddOn[]): { readonly secrets?: readonly string[] } {
  return addOns.length > 0 ? { secrets: addOns.flatMap((addOn) => addOn.secrets) } : {};
}

/** Applies the add-ons one after the other, each on its own: the failure of one does not end the others. */
export async function applyAddOns(session: AddOnSession, addOns: readonly SessionAddOn[]): Promise<void> {
  for (const addOn of addOns) await applyAddOn(session, addOn);
}

/** What `applyAddOn` needs of a session: its run and its mask. */
interface AddOnSession {
  run(script: string): AsyncIterable<SqlEvent>;
  mask(text: string): string;
}

/**
 * Runs the statements of an add-on one by one; the first failure is reported and ends them, never the session. An add-on
 * whose statements all ran is told so.
 */
export async function applyAddOn(session: AddOnSession, addOn: SessionAddOn | undefined): Promise<void> {
  if (!addOn) return;
  try {
    for (const sql of addOn.statements) {
      for await (const event of session.run(sql)) {
        if (event.kind === 'error') {
          addOn.failed(session.mask(event.message));
          return;
        }
      }
    }
    addOn.attached?.();
  } catch (error) {
    addOn.failed(session.mask(error instanceof Error ? error.message : String(error)));
  }
}
