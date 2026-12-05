import { AantjeError } from '../errors';
import { collator } from '../order';
import type { PickItem, WizardUi } from './ports';

// The folder of a connection (#511): a path such as `Customers/Contoso`, nested by `/`. The explorer shows the folders
// above their connections; a connection without one stays at the top level. Only the order of the explorer: a folder
// changes nothing of what the connection opens. This module is part of the webview bundles (through `profile.ts`).

// Control and invisible format characters and line separators: they could reorder what is shown around the name.
const INVISIBLE = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u;

/** The folder as it is kept: its parts between `/` without surrounding blanks, empty parts left out; empty for none. */
export function normalizeFolder(text: string): string {
  return text
    .split('/')
    .map((part) => part.trim())
    .filter((part) => part !== '')
    .join('/');
}

/** A folder holds no control or invisible character; an empty one is none. */
export function validateFolder(value: string): string | undefined {
  return INVISIBLE.test(value) ? 'A folder must not contain control or invisible characters.' : undefined;
}

/** The `folder` of an entry of `aantje.connections`; one that breaks a rule throws `INVALID_PROFILE`, a blank one is none. */
export function parseFolder(raw: unknown): { folder?: string } {
  if (raw === undefined) return {};
  if (typeof raw !== 'string') {
    throw new AantjeError('INVALID_PROFILE', '"folder" must be a text such as "Customers/Contoso".');
  }
  const message = validateFolder(raw);
  if (message !== undefined) throw new AantjeError('INVALID_PROFILE', `"folder": ${message}`);
  const folder = normalizeFolder(raw);
  return folder === '' ? {} : { folder };
}

/** What the setting holds of the folder of a profile. */
export function folderEntry(folder: string | undefined): { folder?: string } {
  return folder === undefined ? {} : { folder };
}

/** The folder that holds a folder: `Customers` for `Customers/Contoso`, empty at the top level. */
export function parentFolder(folder: string): string {
  return folder.includes('/') ? folder.slice(0, folder.lastIndexOf('/')) : '';
}

/** Folders in the order of the explorer: part by part by name, a folder before the folders in it. */
export function byFolder(a: string, b: string): number {
  const [left, right] = [a.split('/'), b.split('/')];
  for (let index = 0; index < Math.min(left.length, right.length); index++) {
    const order = collator.compare(left[index] ?? '', right[index] ?? '');
    if (order !== 0) return order;
  }
  return left.length - right.length;
}

/** Every folder that the connections are in, with the folders above them, in the order of the explorer. */
export function knownFolders(folders: readonly (string | undefined)[]): string[] {
  const known = new Set<string>();
  for (const path of folders) {
    for (let folder = path ?? ''; folder !== ''; folder = parentFolder(folder)) known.add(folder);
  }
  return [...known].toSorted(byFolder);
}

/** The answers of the pick that are no folder: no folder at all, and a folder to type. */
const NO_FOLDER = '';
const NEW_FOLDER = '\u0000';

/**
 * Move to Folder...: an existing folder, a new one that the user types, or no folder. The folder (empty for none), or
 * undefined when the user cancels.
 */
export async function askFolder(
  ui: Pick<WizardUi, 'pick' | 'input'>,
  name: string,
  current: string | undefined,
  known: readonly string[],
): Promise<string | undefined> {
  const item = (label: string, value: string, description?: string): PickItem<string> => {
    const shown = value === (current ?? NO_FOLDER) ? 'Current' : description;
    return { label, value, ...(shown === undefined ? {} : { description: shown }) };
  };
  const picked = await ui.pick(`Move "${name}" to Folder`, [
    item('New Folder...', NEW_FOLDER, 'A folder to type, nested by /'),
    ...known.map((folder) => item(folder, folder)),
    item('No Folder', NO_FOLDER, 'At the top level of the explorer'),
  ]);
  if (picked !== NEW_FOLDER) return picked;
  const typed = await ui.input({
    title: `Move "${name}" to a New Folder`,
    prompt: 'The folder, nested by /, for example Customers/Contoso',
    value: current === undefined ? '' : `${current}/`,
    validate: (value) =>
      normalizeFolder(value) === '' ? 'Enter the name of the folder.' : validateFolder(value),
  });
  return typed === undefined ? undefined : normalizeFolder(typed);
}
