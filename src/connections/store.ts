import { homedir } from 'node:os';
import { AantjeError } from '../errors';
import type { StorageValues } from '../storage/config';
import { StorageSecretStore } from '../storage/secrets';
import type { ConnectionEnvironment } from './environment';
import type { SecretsPort, SettingsPort } from './ports';
import type { IdMemory } from './remembered-ids';
import type { ConnectionProfile } from './profile';
import {
  boundPassword,
  isNameTaken,
  newProfileId,
  parseEntries,
  parseProfiles,
  passwordSecretKey,
  effectiveStorage,
  expandHome,
  passwordSecretValue,
  signsInWithToken,
  toSettingEntry,
  usesSecret,
} from './profile';

/** Profiles in `aantje.connections` and their passwords or tokens in the secret storage; a write touches only its own entry. */
export class ConnectionStore {
  /** The sign-in secrets of the storage of each connection, in the same secret storage and with the same masking. */
  readonly storage: StorageSecretStore;

  constructor(
    private readonly settings: SettingsPort,
    private readonly secrets: SecretsPort,
    /** The ids of the entries without `id`; every read of the setting goes through it, so that all callers see one id. */
    private readonly ids: IdMemory,
    /** Called with every password read or written, so the log redactor knows it. */
    private readonly registerSecret: (value: string) => void = () => undefined,
    /** Ids that a new connection must not get, because entries of an optional module name them. */
    private readonly reserved: () => readonly string[] = () => [],
  ) {
    this.storage = new StorageSecretStore(secrets, registerSecret);
  }

  /** The profiles of the setting; the path of a SQLite or DuckDB file with a leading `~` is in the home folder. */
  list(): ConnectionProfile[] {
    const home = homedir();
    return this.parse(this.settings.read()).profiles.map((profile) => {
      switch (profile.kind) {
        case 'sqlite':
        case 'duckdb':
          return { ...profile, path: expandHome(profile.path, home) };
        case 'plain':
          return profile.path === undefined ? profile : { ...profile, path: expandHome(profile.path, home) };
        default:
          return profile;
      }
    });
  }

  problems(): string[] {
    return this.parse(this.settings.read()).problems;
  }

  get(id: string): ConnectionProfile | undefined {
    return this.list().find((profile) => profile.id === id);
  }

  newId(name: string): string {
    return newProfileId(name, this.rawEntries(), this.ids.all(), this.reserved());
  }

  /**
   * The stored password (or Quack token) for `profile`, but only when it was stored for this exact server
   * (`connectionTarget`). A password stored for another target (the host was edited, or a new entry reused an old one's
   * id) is not returned, so it is never sent to a server it was not given for. The caller passes the profile it is
   * about to connect, which in the wizard is the edited one, not the one still in the settings.
   */
  async password(profile: ConnectionProfile): Promise<string | undefined> {
    if (!usesSecret(profile)) {
      return undefined;
    }
    const raw = await this.secrets.get(passwordSecretKey(profile.id));
    const password = raw === undefined ? undefined : boundPassword(raw, profile);
    this.registerPassword(password);
    return password;
  }

  /** Tells the log redactor about a password in use but not yet stored; empty values are ignored. */
  registerPassword(password: string | undefined): void {
    if (password) {
      this.registerSecret(password);
    }
  }

  /**
   * Appends the profile; without a password, deletes a leftover secret of an earlier profile with that id. The storage
   * values (keys, tokens) go to the secret storage, never to the settings; without any, a leftover entry of an earlier
   * profile with that id is deleted.
   */
  async add(profile: ConnectionProfile, password?: string, storageValues?: StorageValues): Promise<void> {
    const entries = this.rawEntries();
    const profiles = this.parse(entries).profiles;
    if (profiles.some(({ id }) => id === profile.id)) {
      throw new AantjeError('INVALID_PROFILE', `A connection with the id "${profile.id}" already exists.`);
    }
    requireFreeName(profile, profiles);
    await this.settings.write([...entries, toSettingEntry(profile)]);
    await this.setPassword(profile, password);
    await this.setStorageValues(profile, storageValues);
  }

  /**
   * Replaces the profile with the same id. A new password is stored; an empty password keeps the stored one only when it
   * still belongs to this server, and discards it when the target changed (the orphaned password of the old server).
   * A profile that signs in with a token (Entra or AWS IAM) keeps no password. An unchanged profile is not rewritten. New storage values
   * replace the stored ones; without them the stored ones stay only while they still belong to the storage (the same
   * service and sign-in), else they are deleted.
   */
  async update(profile: ConnectionProfile, password?: string, storageValues?: StorageValues): Promise<void> {
    const { entries, profiles, index, current } = this.locate(profile.id);
    requireFreeName(profile, profiles);
    const next = toSettingEntry(profile);
    if (JSON.stringify(toSettingEntry(current)) !== JSON.stringify(next)) {
      await this.settings.write(entries.map((entry, i) => (i === index ? next : entry)));
    }
    if (password) {
      await this.setPassword(profile, password);
    } else if (signsInWithToken(profile)) {
      // A token is fetched for every connect; the password of the earlier sign-in must not stay behind.
      await this.setPassword(profile, undefined);
    } else {
      await this.discardOrphanPassword(profile);
    }
    if (storageValues) {
      await this.setStorageValues(profile, storageValues);
    } else {
      await this.storage.discardOrphan(profile.id, effectiveStorage(profile));
    }
  }

  /**
   * Moves the connection into a folder of the explorer (empty for none). Only its entry is written again, from the entry
   * as the setting has it, so that a path with a leading `~` stays as it is written; an unchanged entry is not written.
   */
  async moveToFolder(id: string, folder: string): Promise<void> {
    await this.rewrite(id, (current) => ({ ...current, folder: folder === '' ? undefined : folder }));
  }

  /**
   * Gives the connection an environment, or none (Set Environment... of the explorer), written as `moveToFolder` writes
   * the folder. A marking only: it reopens nothing.
   */
  async setEnvironment(id: string, environment: ConnectionEnvironment | undefined): Promise<void> {
    await this.rewrite(id, (current) => ({ ...current, environment }));
  }

  // Writes only the entry of the connection again, from the entry as the setting has it; an unchanged entry is not written.
  private async rewrite(
    id: string,
    change: (current: ConnectionProfile) => ConnectionProfile,
  ): Promise<void> {
    const { entries, index, current } = this.locate(id);
    const next = toSettingEntry(change(current));
    if (JSON.stringify(toSettingEntry(current)) !== JSON.stringify(next)) {
      await this.settings.write(entries.map((entry, i) => (i === index ? next : entry)));
    }
  }

  async remove(id: string): Promise<void> {
    const { entries, index } = this.locate(id);
    await this.settings.write(entries.filter((_, i) => i !== index));
    await this.secrets.delete(passwordSecretKey(id));
    await this.storage.delete(id);
    // An entry of an optional module that names the id keeps its saved keys; a hand-written entry without `id` must not
    // take the id and with it the entry of the module and the keys, so the id stays taken on this machine (#401).
    await this.ids.release(id, this.reserved().includes(id));
  }

  /** `parseProfiles` with the remembered ids; the ids it derived are remembered before the entries can change. */
  private parse(raw: unknown) {
    const parsed = parseProfiles(raw, this.ids.all());
    this.ids.remember(parsed.derived);
    return parsed;
  }

  private rawEntries(): unknown[] {
    const value: unknown = this.settings.read();
    if (value === undefined || value === null) {
      return [];
    }
    // Replacing a non-array would destroy what the user wrote.
    if (!Array.isArray(value)) {
      throw new AantjeError(
        'INVALID_PROFILE',
        'The setting "aantje.connections" is not an array. Fix it in the settings, then try again.',
      );
    }
    return value as unknown[];
  }

  private locate(id: string) {
    const entries = this.rawEntries();
    const parsed = parseEntries(entries, this.ids.all());
    const index = parsed.findIndex(({ profile }) => profile?.id === id);
    const current = parsed[index]?.profile;
    if (!current) {
      throw new AantjeError('INVALID_PROFILE', `The connection "${id}" does not exist (any more).`);
    }
    return {
      entries,
      index,
      current,
      profiles: parsed.flatMap(({ profile }) => (profile ? [profile] : [])),
    };
  }

  // File profiles have no password; for Postgres and Quack, no password means none is stored. The secret carries the
  // target the password was given for (`passwordSecretValue`), so a later read can refuse to send it to another server.
  private async setPassword(profile: ConnectionProfile, password: string | undefined): Promise<void> {
    if (!usesSecret(profile)) {
      return;
    }
    if (password) {
      this.registerPassword(password);
      await this.secrets.set(passwordSecretKey(profile.id), passwordSecretValue(profile, password));
    } else {
      await this.secrets.delete(passwordSecretKey(profile.id));
    }
  }

  // A profile without its own storage (or a legacy `azureAccount`, which signs in with Entra) keeps no values.
  private async setStorageValues(
    profile: ConnectionProfile,
    values: StorageValues | undefined,
  ): Promise<void> {
    if (profile.kind === 'quack' || profile.storage === undefined || values === undefined) {
      await this.storage.discardOrphan(profile.id, profile.kind === 'quack' ? undefined : profile.storage);
      return;
    }
    await this.storage.set(profile.id, profile.storage, values);
  }

  // Deletes a stored password that no longer belongs to the profile's server, so a re-targeted connection leaves none
  // behind. A password that still matches the target, and a profile that owns no secret, are left untouched.
  private async discardOrphanPassword(profile: ConnectionProfile): Promise<void> {
    if (!usesSecret(profile)) {
      return;
    }
    const raw = await this.secrets.get(passwordSecretKey(profile.id));
    if (raw !== undefined && boundPassword(raw, profile) === undefined) {
      await this.secrets.delete(passwordSecretKey(profile.id));
    }
  }
}

function requireFreeName(profile: ConnectionProfile, profiles: readonly ConnectionProfile[]): void {
  if (isNameTaken(profile.name, profiles, profile.id)) {
    throw new AantjeError('INVALID_PROFILE', `A connection named "${profile.name}" already exists.`);
  }
}
