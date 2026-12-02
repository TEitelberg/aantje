import type { KeyValueStore } from '../azure/registry';
import { isObject } from '../guards';
import type { RememberedIds } from './profile';

const KEY = 'aantje.connectionIds';

/**
 * The ids that entries of `aantje.connections` without an `id` were given, kept in the global state of the extension.
 * VS Code keeps that state per profile and does not synchronise it; the secret storage that the ids key is shared by
 * all profiles. A new machine or profile starts empty and derives the ids from the setting as it always did. It grows by
 * one name per hand-written entry that was ever seen, until Remove Connection releases the id.
 */
export class IdMemory {
  constructor(private readonly state: KeyValueStore) {}

  all(): RememberedIds {
    const value = this.state.get(KEY);
    return new Map(
      isObject(value)
        ? Object.entries(value).flatMap(([name, id]) =>
            typeof id === 'string' && id !== '' ? [[name, id]] : [],
          )
        : [],
    );
  }

  /**
   * Adds the ids derived for names that have none yet. Windows derive the same ids from the same setting and write the
   * same value. VS Code writes the whole state of the extension from the copy of one window, so a window whose copy is a
   * moment old can drop a name another window has just added; the next read derives it again while its entry is listed.
   */
  remember(derived: ReadonlyMap<string, string>): void {
    const current = this.all();
    if ([...derived].every(([name, id]) => current.get(name) === id)) {
      return;
    }
    // Memento.update changes what `get` returns at once; a failure to persist only means the next start derives again.
    void Promise.resolve(this.state.update(KEY, Object.fromEntries([...current, ...derived]))).catch(
      () => undefined,
    );
  }

  /**
   * Frees the id of a connection that Remove Connection deleted with everything stored under it. With `keep`, the id
   * stays taken, but for no name: a name with that slug, written by hand later, does not get it. The key is the key of
   * no name, because it starts with a space and the key of a name is trimmed.
   */
  async release(id: string, keep = false): Promise<void> {
    const kept = [...this.all()].filter(([, remembered]) => remembered !== id);
    if (keep) {
      kept.push([` removed ${id}`, id]);
    }
    await this.state.update(KEY, Object.fromEntries(kept));
  }
}
