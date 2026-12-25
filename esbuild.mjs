// Bundles the extension into dist/extension.js. Everything is bundled except the `vscode` API and the
// native DuckDB bindings, which ship as regular node_modules inside the (platform specific) VSIX.
import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import * as esbuild from 'esbuild';
import { esbuildOptional, moduleFolders } from './scripts/optional-module.mjs';
import { writeNotices } from './scripts/notices.mjs';

const require = createRequire(import.meta.url);
const watch = process.argv.includes('--watch');

mkdirSync('dist', { recursive: true });
// sql.js loads its WebAssembly binary from disk; the SQLite driver reads it from dist/.
copyFileSync(require.resolve('sql.js/dist/sql-wasm.wasm'), 'dist/sql-wasm.wasm');
// The certificate authorities of Amazon RDS, for the TLS check of a PostgreSQL catalog on RDS.
copyFileSync('deploy/aws/rds-ca-bundle.pem', 'dist/rds-ca-bundle.pem');

// A build carries optional modules only when OPTIONAL_MODULES names their folders or modules.json lists them
// (scripts/optional-module.mjs).
const optional = esbuildOptional(process.cwd(), moduleFolders());

const options = {
  plugins: optional,
  entryPoints: ['src/extension.ts'],
  outfile: 'dist/extension.js',
  bundle: true,
  platform: 'node',
  format: 'cjs',
  target: 'node22',
  sourcemap: true,
  minify: !watch,
  external: ['vscode', '@duckdb/node-bindings*', 'pg-native'],
  // The CloudFormation template of the AWS lake and the built-in SQL templates go into the bundle as text.
  loader: { '.yaml': 'text', '.sql': 'text' },
  logLevel: 'info',
};

// The script of the data grid webview. It bundles only our own code, so it adds nothing to the notices.
const gridClientOptions = {
  plugins: optional,
  entryPoints: ['src/grid/client.ts'],
  outfile: 'dist/grid-client.js',
  bundle: true,
  platform: 'browser',
  format: 'iife',
  target: 'es2022',
  minify: !watch,
  logLevel: 'info',
};

// The script of all report pages (statistics, snapshot report, properties). It bundles ECharts and zrender, whose licences go into the notices.
const reportClientOptions = {
  ...gridClientOptions,
  entryPoints: ['src/shell/client.ts'],
  outfile: 'dist/report-client.js',
  sourcemap: true,
};

// The plans of the results page (Explain, Analysis), apart from grid-client.js: ECharts writes its tooltips as markup.
const planClientOptions = {
  ...gridClientOptions,
  entryPoints: ['src/grid/plan-client.ts'],
  outfile: 'dist/plan-client.js',
  sourcemap: true,
};

// The stdio bridge that Claude Code starts; Node only, nothing of the extension's dependencies.
const bridgeOptions = {
  ...options,
  entryPoints: ['src/mcp/bridge.ts'],
  outfile: 'dist/mcp-bridge.js',
  sourcemap: false,
  external: [],
};

// The AWS SDK, apart from extension.js: it is loaded only when an AWS command runs, so it does not slow every start.
const awsOptions = {
  ...options,
  entryPoints: ['src/aws/sdk.ts'],
  outfile: 'dist/aws-sdk.js',
};

// The page of show_result (ui://aantje/result), one self-contained HTML file with its script inside, as MCP
// Apps hosts render it in a sandboxed frame without network.
const mcpAppOptions = {
  ...gridClientOptions,
  entryPoints: ['src/mcp-app/client.ts'],
  outfile: 'dist/mcp-app.js',
  sourcemap: true,
  plugins: [
    {
      // zod (through the MCP SDK) exports all its locales as one namespace, which esbuild keeps whole (259 kB); the page
      // uses none of them, and zod takes English from locales/en.js itself. ext-apps 2.2 drops them the same way.
      name: 'no-zod-locales',
      setup(build) {
        build.onResolve({ filter: /^\.\.\/locales\/index\.js$/ }, (args) =>
          /zod[\\/]v4[\\/](classic|core|mini)[\\/]/.test(args.importer)
            ? { path: 'zod-locales', namespace: 'empty' }
            : undefined,
        );
        build.onLoad({ filter: /.*/, namespace: 'empty' }, () => ({ contents: 'export {};', loader: 'js' }));
      },
    },
    {
      name: 'mcp-app-html',
      setup(build) {
        build.onEnd((result) => {
          if (result.errors.length > 0) return;
          const script = readFileSync('dist/mcp-app.js', 'utf8')
            .replace(/\n\/\/# sourceMappingURL=.*\s*$/, '')
            .replaceAll('</script', '<\\/script');
          const page = readFileSync('src/mcp-app/page.html', 'utf8');
          writeFileSync(
            'dist/mcp-app.html',
            page.replace('/*APP*/', () => script),
          );
        });
      },
    },
  ],
};

const bundles = [
  options,
  gridClientOptions,
  reportClientOptions,
  planClientOptions,
  bridgeOptions,
  awsOptions,
  mcpAppOptions,
];

if (watch) {
  await Promise.all(bundles.map(async (config) => (await esbuild.context(config)).watch()));
} else {
  await Promise.all(bundles.map((config) => esbuild.build(config)));
  writeNotices({
    mapFiles: [
      'dist/extension.js.map',
      'dist/report-client.js.map',
      'dist/plan-client.js.map',
      'dist/aws-sdk.js.map',
      'dist/mcp-app.js.map',
    ],
    outFile: 'THIRD-PARTY-NOTICES.md',
  });
}
