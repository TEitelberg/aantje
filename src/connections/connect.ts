import type { CatalogInfo } from '../catalog/model';
import type { OpenedCatalog } from '../catalog/open';
import { isAantjeError } from '../errors';
import { signsInWithToken, usesSecret } from './profile';
import type { ConnectionProfile } from './profile';
import type { ConnectionStore } from './store';

export interface ConnectDeps {
  readonly store: Pick<ConnectionStore, 'password' | 'registerPassword' | 'update'>;
  /** The token that is the password of a login with Entra (`azureAuth: "entra"`) or AWS IAM (`awsAuth: "iam"`). */
  signInToken?: (profile: ConnectionProfile) => Promise<string>;
  /**
   * Opens the catalog; `test` opens it for a connection test, which may be of a profile that is not saved: a DuckDB
   * database without DuckLake is then not kept open for the connection.
   */
  open(profile: ConnectionProfile, password: string | undefined, purpose?: 'test'): Promise<OpenedCatalog>;
  /** Asks for the password; `previousRejected` means a stored one was refused. Undefined or empty means cancelled. */
  askPassword(profile: ConnectionProfile, previousRejected: boolean): Promise<string | undefined>;
}

/**
 * Opens a profile's catalog; a PostgreSQL or Quack profile asks for its password or token once, after `AUTH_FAILED`,
 * and stores it only after it worked.
 */
export async function openWithPassword(
  profile: ConnectionProfile,
  deps: ConnectDeps,
): Promise<OpenedCatalog> {
  if (!usesSecret(profile)) {
    return deps.open(profile, undefined);
  }
  if (signsInWithToken(profile) && deps.signInToken) {
    // A new token for every open; a rejected one is no reason to ask for a password that does not exist.
    return deps.open(profile, await deps.signInToken(profile));
  }
  const stored = await deps.store.password(profile);
  try {
    return await deps.open(profile, stored);
  } catch (error) {
    if (!isAantjeError(error) || error.code !== 'AUTH_FAILED') {
      throw error;
    }
    const typed = await deps.askPassword(profile, stored !== undefined);
    if (!typed) {
      throw error;
    }
    return openAndStore(profile, typed, deps);
  }
}

/**
 * Opens and closes the catalog to test a profile with the password the user typed. An Entra login has no password: it
 * is tested with a token, as it connects.
 */
export async function testConnection(
  profile: ConnectionProfile,
  password: string | undefined,
  deps: ConnectDeps,
): Promise<CatalogInfo> {
  const { reader, info } = await openForTest(profile, password, deps);
  await reader.close();
  return info;
}

/** Opens the catalog with the password the user typed; an Entra login is opened with a token, as it connects. */
export function openForTest(
  profile: ConnectionProfile,
  password: string | undefined,
  deps: ConnectDeps,
): Promise<OpenedCatalog> {
  return signsInWithToken(profile) ? openWithPassword(profile, deps) : deps.open(profile, password, 'test');
}

async function openAndStore(
  profile: ConnectionProfile,
  password: string,
  deps: ConnectDeps,
): Promise<OpenedCatalog> {
  deps.store.registerPassword(password);
  const opened = await deps.open(profile, password);
  try {
    await deps.store.update(profile, password);
  } catch (error) {
    // Report the failed store, not a failed close after it.
    await opened.reader.close().catch(() => undefined);
    throw error;
  }
  return opened;
}
