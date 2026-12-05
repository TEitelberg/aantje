import { randomUUID } from 'node:crypto';
import { mkdtemp, open, rename, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

/**
 * The file that a run is about to write. `discard` removes what the run left there after a failure or a cancel, but only
 * when there was no file before: a file that the user had must not go. A writer that replaces an existing file keeps the
 * old one when it fails (DuckDB's COPY writes it through a temporary file and removes a partial new file itself).
 */
export interface PendingFile {
  readonly path: string;
  discard(): Promise<void>;
}

// An engine that was released at a cancel may still hold the file open for a moment; Windows refuses to delete it then.
const ATTEMPTS = 10;
const RETRY_MS = 100;

/** Notes whether the file exists now, before the run writes it. */
export async function pendingFile(path: string): Promise<PendingFile> {
  const existed = await stat(path).then(
    () => true,
    () => false,
  );
  return {
    path,
    discard: async () => {
      if (existed) return;
      for (let attempt = 1; attempt <= ATTEMPTS; attempt++) {
        try {
          await rm(path, { force: true });
          return;
        } catch {
          // Best effort: a file that stays locked is left; the run already reported its failure or cancel.
          if (attempt < ATTEMPTS) await sleep(RETRY_MS * attempt);
        }
      }
    },
  };
}

/** Runs `write`, which writes the file; when it throws, also at a cancel, the partial file goes (see `PendingFile`). */
export async function writingFile<T>(path: string, write: () => Promise<T>): Promise<T> {
  const file = await pendingFile(path);
  try {
    return await write();
  } catch (error) {
    await file.discard();
    throw error;
  }
}

/** Adds text to a file in UTF-8; the next call waits for the one before. */
export type Append = (text: string) => Promise<void>;

/**
 * Writes a text file through `write`, which hands its parts to `append` one after the other, so the whole text is never
 * in memory. The parts go to a temporary file next to `path`, which replaces `path` only when `write` has ended: a failure
 * or a cancel leaves no partial file and keeps a file that was there. A part appended after a failure goes nowhere.
 */
export async function replacingFile<T>(path: string, write: (append: Append) => Promise<T>): Promise<T> {
  const temporary = join(dirname(path), `.${basename(path)}.${randomUUID().slice(0, 8)}.tmp`);
  return writingFile(temporary, async () => {
    const handle = await open(temporary, 'wx');
    let closing: Promise<void> | undefined;
    const close = (): Promise<void> => (closing ??= handle.close());
    try {
      const result = await write(async (text) => {
        if (closing) throw new Error('The file is closed.');
        await handle.write(text, null, 'utf8');
      });
      await close();
      await rename(temporary, path);
      return result;
    } finally {
      // Closed before `writingFile` removes the temporary file, which Windows refuses while it is open.
      await close().catch(() => undefined);
    }
  });
}

/**
 * Puts `before` in front of the text of a file and `after` behind it, through `replacingFile`: the page around the table
 * that DuckDB wrote as HTML (#504). The file is read in parts, so its text is never whole in memory; a failure leaves
 * the file as it was.
 */
export async function wrapFile(path: string, before: string, after: string): Promise<void> {
  await replacingFile(path, async (append) => {
    await append(before);
    // Closed before the new file replaces it, which Windows refuses while the file is open.
    const source = await open(path, 'r');
    try {
      for await (const part of source.createReadStream({ encoding: 'utf8', autoClose: false })) {
        await append(String(part));
      }
    } finally {
      await source.close();
    }
    await append(after);
  });
}

/**
 * A file that the user chose is not always one of this machine: in code-server "Show Local" picks a file on the computer
 * of the browser, and other file systems of VS Code exist too. DuckDB and the writers of aantje write files here, so such
 * a file is written to a temporary folder first (`temporaryPathFor`, the same name) and `savingTo` delivers it.
 */
export async function temporaryPathFor(name: string): Promise<string> {
  return join(await mkdtemp(join(tmpdir(), 'aantje-save-')), basename(name));
}

/**
 * Runs `write`, which writes `path`. For a temporary path, `deliver` then brings the written file to the place that the
 * user chose, and the temporary folder goes in any case; a write that wrote nothing (a cancelled question) delivers
 * nothing.
 */
export async function savingTo<T>(
  target: { readonly path: string; readonly temporary: boolean },
  write: () => Promise<T>,
  deliver: () => PromiseLike<void>,
): Promise<T> {
  if (!target.temporary) return write();
  try {
    const result = await write();
    const written = await stat(target.path).then(
      () => true,
      () => false,
    );
    if (written) await deliver();
    return result;
  } finally {
    await rm(dirname(target.path), { recursive: true, force: true });
  }
}
