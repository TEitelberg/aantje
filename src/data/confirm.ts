import type { ConnectionProfile } from '../connections/profile';
import { AantjeError } from '../errors';
import { targetOf, trustKey } from './trust';
import type { ViewTrustStore } from './trust';

/** The question to the user, shown as a modal dialog with one button. */
export interface TrustRequest {
  readonly message: string;
  readonly detail: string;
  readonly accept: string;
}

interface ViewConfirmationDeps {
  readonly trust: Pick<ViewTrustStore, 'isTrusted' | 'trust'>;
  /** Resolves to whether the user accepted; closing the dialog declines. */
  ask(request: TrustRequest): Promise<boolean>;
  /** The clock, in ms; for the time that a decline is remembered. */
  readonly now?: () => number;
}

/**
 * How long a decline is remembered for a connection when somebody other than the user asks (the MCP client): a client that
 * retries must not block the window with a dialog at every call (#428). After it the question is asked again. The user's
 * own actions ask every time: a Refresh and a new try are a new wish.
 */
export const DECLINE_MEMORY_MS = 5 * 60 * 1000;

/**
 * Asks once per connection (again after its target changed) before a view is resolved, throws `ABORTED` on decline;
 * concurrent views share one question. `asker` names who asks when it is not the user's own action, for the dialog; such a
 * decline is remembered for `DECLINE_MEMORY_MS`.
 */
export function viewConfirmation(
  deps: ViewConfirmationDeps,
): (profile: ConnectionProfile, asker?: string) => Promise<void> {
  const pending = new Map<string, Promise<void>>();
  const declined = new Map<string, number>();
  const now = deps.now ?? Date.now;

  const refusal = (profile: ConnectionProfile): AantjeError =>
    new AantjeError(
      'ABORTED',
      `You did not trust the connection "${profile.name}", so its views are not resolved.`,
    );

  const decide = async (
    profile: ConnectionProfile,
    key: string,
    asker: string | undefined,
  ): Promise<void> => {
    const plain = profile.kind === 'plain';
    const where = plain ? 'database' : 'catalog';
    const refused = plain
      ? 'a view whose SQL is assembled while it runs'
      : 'a view that calls the maintenance functions of DuckLake';
    const accepted = await deps.ask({
      message: `${asker === undefined ? '' : `${asker} asks. `}A view or macro runs the SQL that is stored in the ${where} of "${profile.name}", with your rights on this machine: it can read files and use the network. aantje refuses ${refused} when it shows the rows, resolves the columns or creates a notebook, but this is no sandbox, and a view that SQL of yours touches in the SQL editor is not checked. Resolve views only for ${where}s that you trust.`,
      detail: `${plain ? 'Database' : 'Catalog'}: ${targetOf(profile)}\nYou are asked again when the connection points to another place.`,
      accept: 'Trust and Resolve Views',
    });
    if (!accepted) {
      if (asker !== undefined) declined.set(key, now());
      throw refusal(profile);
    }
    declined.delete(key);
    await deps.trust.trust(profile);
  };

  return (profile, asker) => {
    if (deps.trust.isTrusted(profile)) {
      return Promise.resolve();
    }
    const key = trustKey(profile);
    const since = asker === undefined ? undefined : declined.get(key);
    if (since !== undefined && now() - since < DECLINE_MEMORY_MS) return Promise.reject(refusal(profile));
    let question = pending.get(key);
    if (!question) {
      question = decide(profile, key, asker).finally(() => pending.delete(key));
      pending.set(key, question);
    }
    return question;
  };
}

/** What `readTrusting` asks: the trust the user gave, and the question that records it or throws `ABORTED`. */
export interface TrustGate {
  readonly viewsTrusted: (profile: ConnectionProfile) => boolean;
  readonly confirmViews: (profile: ConnectionProfile) => Promise<void>;
}

/**
 * Runs a read with the current trust. When the guard refuses an untrusted view that it finds at the snapshot, asks once
 * and reads again trusted. This covers a table node that is a view at an older snapshot, and the snapshot report,
 * which never passes a tree node. A decline is the `ABORTED` error of the question, and nothing is read again.
 */
export async function readTrusting<T>(
  profile: ConnectionProfile,
  gate: TrustGate,
  read: (trusted: boolean) => Promise<T>,
): Promise<T> {
  try {
    return await read(gate.viewsTrusted(profile));
  } catch (error) {
    if (!(error instanceof AantjeError) || error.code !== 'VIEW_UNTRUSTED') {
      throw error;
    }
    await gate.confirmViews(profile);
    return await read(true);
  }
}
