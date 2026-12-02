// How the folders of the optional modules are compared (#450). A list in OPTIONAL_MODULES may spell one folder as
// `src/a`, `src/a/`, `./src/a` or, in PowerShell, `src\A`; the build, the merge and the tests must take
// them for the same folder.
import { posix } from 'node:path';

/** The folder with forward slashes, without `./` and `..` parts and without a slash at the end. */
export function cleanFolder(folder) {
  return posix.normalize(folder.trim().replaceAll('\\', '/')).replace(/(?<=.)\/+$/, '');
}

/** What two spellings of one folder have in common: the clean folder, and on Windows, whose paths have no case, in lower case. */
export function folderKey(folder) {
  const clean = cleanFolder(folder);
  return process.platform === 'win32' ? clean.toLowerCase() : clean;
}

/** Whether both name the same folder. */
export function sameFolder(a, b) {
  return folderKey(a) === folderKey(b);
}
