// Ids of the objects of a `plain` database. DuckDB numbers its catalog entries anew each time it opens a file, so the
// ids of the tree (which keep what is expanded) are taken from the names instead: a 48-bit FNV-1a hash of the parts,
// below 2^53 so that a number holds it exactly. Two names that hash alike get the next free number in the order they
// were read, so ids stay unique; such a pair is too rare for the ids of one database to drift because of it.

const OFFSET = 0xcbf29ce484222325n;
const PRIME = 0x100000001b3n;
const MASK = (1n << 48n) - 1n;

/** The hash of the parts, joined by a separator that no name of DuckDB contains. */
export function nameHash(...parts: readonly string[]): number {
  let hash = OFFSET;
  for (const byte of new TextEncoder().encode(parts.join('\u0000'))) {
    hash = ((hash ^ BigInt(byte)) * PRIME) & 0xffffffffffffffffn;
  }
  // Never 0: some callers take 0 for "none".
  return Number(hash & MASK) || 1;
}

/** Hands out unique ids by name: the hash, or the next free number after it when another name has it. */
export class StableIds {
  private readonly byKey = new Map<string, number>();
  private readonly taken = new Set<number>();

  of(...parts: readonly string[]): number {
    const key = parts.join('\u0000');
    const known = this.byKey.get(key);
    if (known !== undefined) return known;
    let id = nameHash(...parts);
    while (this.taken.has(id)) id = (id % Number(MASK)) + 1;
    this.taken.add(id);
    this.byKey.set(key, id);
    return id;
  }
}
