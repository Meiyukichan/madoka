/**
 * Build: two entry points → `lib/index.js` (host ESM) + `lib/client.js` (browser ESM), both minified.
 *
 * Contract (see `docs/design/00-overview.zh.md` §3):
 * - `lib/` has only these two JS files (minified source) plus `lib/types/**` declarations;
 * - `undici` / `@primno/dpapi` must be external — lazy loading relies on `createRequire`, so they must not be bundled;
 * - bare imports in the client are limited to specifiers on the platform module table.
 *
 * Implementation note: this invokes the **esbuild CLI** (`spawnSync` + `stdio: 'inherit'`) rather than its JS API —
 * the latter starts a child process communicating over a pipe, which fails with EPERM in a restricted sandbox.
 *
 * @module dsh-magica-spellbook/scripts/build
 */

import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const cli = fileURLToPath(new URL('../node_modules/esbuild/bin/esbuild', import.meta.url))

const HOST_EXTERNALS = ['undici', '@primno/dpapi', '@deepseek-ai/*']
const CLIENT_EXTERNALS = [
  'react',
  'react/jsx-runtime',
  'react-dom',
  'react-dom/client',
  '@deepseek-ai/cordis',
  '@deepseek-ai/dsh-client-store',
  '@deepseek-ai/dsh-client-ui-slots',
  '@deepseek-ai/dsh-client-ui-primitives',
  '@deepseek-ai/dsh-client-ui-dockkit',
]

function run(args) {
  const result = spawnSync(process.execPath, [cli, ...args], { stdio: 'inherit' })
  if (result.status !== 0) process.exit(result.status ?? 1)
}

// Note: **no deletion here**. esbuild overwrites lib/index.js and lib/client.js directly, and tsc overwrites
// lib/types/**; after renaming source files old declarations may linger, handled manually (see scripts/rm.mjs's dry-run report).

run([
  'src/index.ts',
  '--bundle',
  '--format=esm',
  '--platform=node',
  '--target=node22',
  '--minify',
  '--legal-comments=none',
  '--outfile=lib/index.js',
  ...HOST_EXTERNALS.flatMap((name) => [`--external:${name}`]),
])

run([
  'src/agent/index.ts',
  '--bundle',
  '--format=esm',
  '--platform=node',
  '--target=node22',
  '--minify',
  '--legal-comments=none',
  '--outfile=lib/agent.js',
  ...HOST_EXTERNALS.flatMap((name) => [`--external:${name}`]),
])

run([
  'src/client/index.ts',
  '--bundle',
  '--format=esm',
  '--platform=browser',
  '--target=es2022',
  '--jsx=automatic',
  '--minify',
  '--legal-comments=none',
  '--define:process.env.NODE_ENV="production"',
  '--define:import.meta.env.MODE="production"',
  '--outfile=lib/client.js',
  ...CLIENT_EXTERNALS.flatMap((name) => [`--external:${name}`]),
])
