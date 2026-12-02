// package.json for the time of a run of the integration tests (#453). The host loads the folder of the repository as the
// extension, so a run with optional modules has their contributions in package.json while it lasts and puts the file back
// when it ends. A run that is killed cannot. So before the merge the file as it was goes to out/package.json.unmerged, and
// the hash of the merged file to out/package.json.merged-sha256 (out/ is not under git). Whoever comes next puts the file
// back only while it is still the file that the run wrote: after an edit of package.json, a checkout or a switch of the
// branch it is the developer's, and the copy stays for them.
//
//   node scripts/run-manifest.mjs --restore            what the next run does first
//   node scripts/run-manifest.mjs --check [folder...]  what scripts/package.ps1 does first (the folders of the modules)
import { createHash } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { clashes, mergedManifestText } from './optional-module.mjs';

const files = (root) => ({
  manifest: join(root, 'package.json'),
  unmerged: join(root, 'out', 'package.json.unmerged'),
  stamp: join(root, 'out', 'package.json.merged-sha256'),
});
const sha256 = (data) => createHash('sha256').update(data).digest('hex');
const forget = (...paths) => paths.forEach((path) => rmSync(path, { force: true }));

const HOW_TO_RESOLVE =
  'out/package.json.unmerged is package.json as it was before the run. If package.json still holds the contributions ' +
  'of the modules, put your own edits into out/package.json.unmerged and copy that file over package.json; if it does ' +
  'not, keep package.json. Then delete out/package.json.unmerged and out/package.json.merged-sha256, or run ' +
  '`node scripts/run-manifest.mjs --restore` to check again.';

/**
 * Puts the contributions of the modules into package.json for the time of a run, after the copy that restoreManifest
 * puts back. Nothing is touched when two contributions clash, and a copy that an earlier run left (see restoreManifest)
 * is never overwritten.
 */
export function mergeForRun(root, folders) {
  const { manifest, unmerged, stamp } = files(root);
  if (existsSync(unmerged)) {
    throw new Error(
      'A run with modules cannot start while out/package.json.unmerged, the copy that a killed run left, is there; ' +
        `package.json was not changed. ${HOW_TO_RESOLVE}`,
    );
  }
  const merged = mergedManifestText(root, folders);
  mkdirSync(dirname(unmerged), { recursive: true });
  copyFileSync(manifest, unmerged);
  writeFileSync(stamp, sha256(merged));
  writeFileSync(manifest, merged);
}

/**
 * Puts package.json back as mergeForRun found it, and removes the copy and the hash. A killed run is in one of three
 * states when the next one looks: package.json is the file that was written (put it back), it is what the copy holds
 * already (a checkout, or the kill came before the merge: remove the copy), or it is something else, edited or from
 * another branch (leave both files). Returns the warning for the third state, else undefined.
 */
export function restoreManifest(root) {
  const { manifest, unmerged, stamp } = files(root);
  if (!existsSync(unmerged)) return undefined;
  const current = readFileSync(manifest);
  if (current.equals(readFileSync(unmerged))) {
    forget(unmerged, stamp);
    return undefined;
  }
  if (existsSync(stamp) && sha256(current) === readFileSync(stamp, 'utf8').trim()) {
    copyFileSync(unmerged, manifest);
    forget(unmerged, stamp);
    return undefined;
  }
  return `package.json is not the merged file that a run of the integration tests wrote, so it was left as it is. ${HOW_TO_RESOLVE}`;
}

/**
 * What keeps a package from being built from package.json: the copy that a run left, or contributions of `folders` (the
 * modules of this tree) that package.json already has. Undefined when there is nothing.
 */
export function staleManifest(root, folders = []) {
  const { manifest, unmerged } = files(root);
  if (existsSync(unmerged)) {
    return `A run of the integration tests with modules was killed and left package.json or a copy of it. A package built now could carry the contributions of the modules. ${HOW_TO_RESOLVE}`;
  }
  const fragments = folders.map((folder) =>
    JSON.parse(readFileSync(join(root, folder, 'manifest.json'), 'utf8')),
  );
  const held = clashes(JSON.parse(readFileSync(manifest, 'utf8')), fragments);
  return held.length === 0
    ? undefined
    : `package.json already has ${held.length} contributions of the modules of this tree (${held.slice(0, 2).join(', ')}, ...): a killed run or a package left it merged, and a package built now would carry them. \`git diff package.json\` shows them; \`git checkout -- package.json\` puts the committed file back if it has no edit of yours.`;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const root = join(dirname(fileURLToPath(import.meta.url)), '..');
  const [mode, ...folders] = process.argv.slice(2);
  const problem =
    mode === '--restore'
      ? restoreManifest(root)
      : mode === '--check'
        ? staleManifest(root, folders)
        : undefined;
  if (problem) {
    console.error(problem);
    process.exit(1);
  }
}
