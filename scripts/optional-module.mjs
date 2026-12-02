// The optional modules of a build (#164, #169). Without any, a build uses the stand-ins of src/optional/. With them, each
// value of OPTIONAL_MODULES is the folder of a module (for example `src/<module>`): a stand-in `src/optional/<name>.ts` is
// replaced by `<folder>/optional/<name>.ts` (by a file that combines them when several modules have one, and for `sql` also for one), and
// `<folder>/manifest.json`, the contributions of a module, is merged into package.json by
// `node scripts/optional-module.mjs --merge-manifest` before a package is made.
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { cleanFolder, folderKey } from './module-folder.mjs';

const STAND_INS = new Set([
  'about',
  'host.vscode',
  'results',
  'reports',
  'sql',
  'tree',
  'parameters',
  'mcp',
  'connections',
]);
// The namespace of the file that esbuild and vite make for a stand-in that several modules replace.
const COMBINED = 'optional-combined';

const slash = (path) => path.replaceAll('\\', '/');

/**
 * The folders of the modules of this environment, relative to the root, with forward slashes and without a repeated one,
 * also not under another spelling (`src/a/`, `./src/a`, and on Windows `SRC\a`). OPTIONAL_MODULES is a list separated by
 * commas; OPTIONAL_MODULE, its name for one module, is read when it is not there. An empty value and `none` mean no module.
 * Without either, a build carries the modules that `modules.json` at the root lists (none yet).
 */
export function moduleFolders(env = process.env, root = process.cwd()) {
  const value = (env.OPTIONAL_MODULES ?? env.OPTIONAL_MODULE)?.trim();
  if (value === undefined) {
    const file = join(root, 'modules.json');
    return existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')).modules : [];
  }
  if (value === '' || value === 'none') return [];
  const found = new Map();
  for (const folder of value.split(/[,;]/).filter((entry) => entry.trim() !== '')) {
    if (!found.has(folderKey(folder))) found.set(folderKey(folder), cleanFolder(folder));
  }
  return [...found.values()];
}

// The name of the stand-in that `path` is, or undefined when it is none.
function standInName(root, path) {
  const standIn = /[\\/]src[\\/]optional[\\/]([a-z.]+)$/.exec(path);
  return standIn &&
    STAND_INS.has(standIn[1]) &&
    resolve(path) === resolve(root, 'src', 'optional', standIn[1])
    ? standIn[1]
    : undefined;
}

/** The files of the modules that replace the stand-in `name`, in the order of the modules; a module may leave one out. */
export function moduleFiles(root, folders, name) {
  return folders
    .map((folder) => join(root, folder, 'optional', `${name}.ts`))
    .filter((file) => existsSync(file));
}

// One module is taken as its file is, except for `sql`: its lists are read as they are, and a module that has no list of
// one kind would leave it undefined; `combinedSource` makes it empty. Every module of this repository exports all four
// lists, so its build raises no warning (#394); the `?? []` stays for a module of another folder that leaves one out, which
// esbuild then warns of.
const standsAlone = (name, files) => files.length === 1 && name !== 'sql';

/**
 * The source of the stand-in `name` for several modules: the lists one after the other in the order of the modules, and
 * for the part in the extension host the one host that src/optional/combine.vscode.ts makes of them.
 */
export function combinedSource(root, name, files) {
  const imports = files.map((file, index) => `import * as m${index} from ${JSON.stringify(slash(file))};`);
  const all = (key) => files.map((_, index) => `...(m${index}.${key} ?? [])`).join(', ');
  switch (name) {
    case 'results':
      return [...imports, `export const resultActions = [${all('resultActions')}];`].join('\n');
    case 'reports':
      return [...imports, `export const reportPages = [${all('reportPages')}];`].join('\n');
    case 'sql':
      return [
        ...imports,
        `export const WRITING_PRAGMA_PREFIXES = [${all('WRITING_PRAGMA_PREFIXES')}];`,
        `export const WRITING_FUNCTION_PREFIXES = [${all('WRITING_FUNCTION_PREFIXES')}];`,
        `export const FILE_FUNCTION_PREFIXES = [${all('FILE_FUNCTION_PREFIXES')}];`,
        `export const MODULE_STATEMENTS = [${all('MODULE_STATEMENTS')}];`,
      ].join('\n');
    case 'parameters':
      return [...imports, `export const parameterTypes = [${all('parameterTypes')}];`].join('\n');
    case 'about':
      return [...imports, `export const moduleNames = [${all('moduleNames')}];`].join('\n');
    case 'tree':
      return [
        ...imports,
        `import { combineTrees } from ${JSON.stringify(slash(join(root, 'src', 'optional', 'combine')))};`,
        `export const optionalTree = combineTrees([${files.map((_, index) => `m${index}.optionalTree`).join(', ')}]);`,
      ].join('\n');
    case 'connections':
      return [
        ...imports,
        `import { combineConnections } from ${JSON.stringify(slash(join(root, 'src', 'optional', 'combine')))};`,
        `export const optionalConnections = combineConnections([${files.map((_, index) => `m${index}.optionalConnections`).join(', ')}]);`,
      ].join('\n');
    case 'mcp':
      return [
        ...imports,
        `import { combineMcp } from ${JSON.stringify(slash(join(root, 'src', 'optional', 'combine')))};`,
        `export const optionalMcp = combineMcp([${files.map((_, index) => `m${index}.optionalMcp`).join(', ')}]);`,
      ].join('\n');
    case 'host.vscode':
      return [
        ...imports,
        `import { combineHosts } from ${JSON.stringify(slash(join(root, 'src', 'optional', 'combine.vscode')))};`,
        `export const optionalHost = combineHosts([${files.map((_, index) => `m${index}.optionalHost`).join(', ')}]);`,
      ].join('\n');
    default:
      throw new Error(`${name} is no stand-in of src/optional/.`);
  }
}

/** The esbuild plugin that swaps the stand-ins for the modules; none without a module. */
export function esbuildOptional(root, folders) {
  return folders.length === 0
    ? []
    : [
        {
          name: 'optional-modules',
          setup(build) {
            build.onResolve({ filter: /\/optional\/[a-z.]+$/ }, (args) => {
              if (!args.path.startsWith('.')) return undefined;
              const name = standInName(root, resolve(args.resolveDir, args.path));
              const files = name === undefined ? [] : moduleFiles(root, folders, name);
              if (files.length === 0) return undefined;
              return standsAlone(name, files)
                ? { path: files[0] }
                : { path: name, namespace: COMBINED, pluginData: { files } };
            });
            build.onLoad({ filter: /.*/, namespace: COMBINED }, (args) => ({
              contents: combinedSource(root, args.path, args.pluginData.files),
              loader: 'ts',
              resolveDir: root,
            }));
          },
        },
      ];
}

/**
 * The same for vite and vitest. A stand-in that several modules replace becomes a file of its own in
 * node_modules/.cache, named by its text: vite and vitest load files, not virtual modules, reliably.
 */
export function viteOptional(root, folders) {
  return folders.length === 0
    ? []
    : [
        {
          name: 'optional-modules',
          enforce: 'pre',
          resolveId(source, importer) {
            if (importer === undefined || !source.startsWith('.') || !/\/optional\/[a-z.]+$/.test(source)) {
              return undefined;
            }
            const name = standInName(root, resolve(dirname(importer), source));
            const files = name === undefined ? [] : moduleFiles(root, folders, name);
            if (files.length === 0) return undefined;
            if (standsAlone(name, files)) return files[0];
            const text = combinedSource(root, name, files);
            const folder = join(root, 'node_modules', '.cache', 'aantje-optional');
            const file = join(
              folder,
              `${name}-${createHash('sha1').update(text).digest('hex').slice(0, 12)}.ts`,
            );
            if (!existsSync(file)) {
              mkdirSync(folder, { recursive: true });
              writeFileSync(file, text);
            }
            return file;
          },
        },
      ];
}

// Appends what a module contributes to the manifest: commands, submenus, the entries of each menu and the groups of the
// configuration. A key of `menus` that the manifest does not have yet is created.
export function mergeManifest(manifest, fragment) {
  const contributes = manifest.contributes;
  contributes.commands = [...(contributes.commands ?? []), ...(fragment.commands ?? [])];
  contributes.submenus = [...(contributes.submenus ?? []), ...(fragment.submenus ?? [])];
  for (const [menu, entries] of Object.entries(fragment.menus ?? {})) {
    contributes.menus[menu] = [...(contributes.menus[menu] ?? []), ...entries];
  }
  contributes.configuration = [...(contributes.configuration ?? []), ...(fragment.configuration ?? [])];
  return manifest;
}

/**
 * What a contribution has that another one has already: a command, a submenu or a setting of the manifest or of an
 * earlier fragment. Empty when every one is its own; a build that finds one must not go on.
 */
export function clashes(manifest, fragments) {
  const taken = (list, key) => new Set((list ?? []).map((entry) => entry[key]));
  const commands = taken(manifest.contributes.commands, 'command');
  const submenus = taken(manifest.contributes.submenus, 'id');
  const settings = new Set(
    (manifest.contributes.configuration ?? []).flatMap((group) => Object.keys(group.properties ?? {})),
  );
  const found = [];
  fragments.forEach((fragment, index) => {
    for (const { command } of fragment.commands ?? []) {
      if (commands.has(command)) found.push(`the command ${command} (module ${index + 1})`);
      commands.add(command);
    }
    for (const { id } of fragment.submenus ?? []) {
      if (submenus.has(id)) found.push(`the submenu ${id} (module ${index + 1})`);
      submenus.add(id);
    }
    for (const group of fragment.configuration ?? []) {
      for (const key of Object.keys(group.properties ?? {})) {
        if (settings.has(key)) found.push(`the setting ${key} (module ${index + 1})`);
        settings.add(key);
      }
    }
  });
  return found;
}

/**
 * The text of package.json in `root` with the contributions of the modules in `folders` merged in. Throws, and has changed
 * nothing, when two contributions share a command, a submenu or a setting.
 */
export function mergedManifestText(root, folders) {
  const manifest = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
  const fragments = folders.map((folder) =>
    JSON.parse(readFileSync(join(root, folder, 'manifest.json'), 'utf8')),
  );
  const found = clashes(manifest, fragments);
  if (found.length > 0) throw new Error(`Two contributions share ${found.join(', ')}.`);
  for (const fragment of fragments) mergeManifest(manifest, fragment);
  return `${JSON.stringify(manifest, null, 2)}\n`;
}

if (process.argv[1] === fileURLToPath(import.meta.url) && process.argv.includes('--merge-manifest')) {
  const folders = moduleFolders();
  if (folders.length === 0) {
    console.log('No optional module: package.json stays as it is.');
  } else {
    try {
      writeFileSync('package.json', mergedManifestText(process.cwd(), folders));
    } catch (error) {
      console.error(error.message);
      process.exit(1);
    }
    console.log(`The contributions of ${folders.join(', ')} are merged into package.json.`);
  }
}
