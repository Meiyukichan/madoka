/**
 * Build: two entries →
 *   - `lib/index.js`  host half (ESM / node22 / minified)
 *   - `lib/client.js` client half (CJS closure factory / minified)
 *
 * Contract (see docs/design/04 §4):
 * - `lib/` may contain only `index.js`, `client.js`, and `lib/types/**` (declaration files):
 *   **no `*.js.map` is produced** (repo hard rule; the build also cleans up historical leftovers at the end).
 * - The client's bare imports are limited to the 9 specifiers in the "platform module table"
 *   (dsh source `packages/client/web/src/platform.ts:7-21`); everything else must be bundled.
 * - The client must be a `window.__ModuleLoader__.load({ id, factory })` closure factory, with both
 *   intro/footer present; otherwise the module system cannot reclaim its `<style>` and side effects.
 *
 * Implementation note: this calls the **esbuild CLI** (`spawnSync` + `stdio:'inherit'`), not its JS
 * API — the latter spawns a pipe-communicating child process, which gets EPERM in the restricted sandbox.
 * @module dsh-magica-rune/scripts/build
 */

import { existsSync, readdirSync, rmSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const PKG = '@meiyukichan/dsh-magica-rune'
const LIB_DIR = fileURLToPath(new URL('../lib', import.meta.url))

/** Platform module table (do not add/remove): these specifiers are injected by the shell and not bundled. */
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

const CLIENT_BANNER = [
  `window.__ModuleLoader__.load({ id: ${JSON.stringify(PKG)}, factory: (require) => {`,
  'var module = { exports: {} }; var exports = module.exports;',
].join('\n')

const CLIENT_FOOTER = 'return module.exports; } });'

/** Find the esbuild executable among candidates (local first, then a sibling package in this repo). */
function findEsbuild() {
  const candidates = [
    new URL('../node_modules/esbuild/bin/esbuild', import.meta.url),
    new URL('../../dsh-magica-spellbook/node_modules/esbuild/bin/esbuild', import.meta.url),
  ].map(url => fileURLToPath(url))
  for (const candidate of candidates) if (existsSync(candidate)) return candidate
  throw new Error(`esbuild not found; looked in:\n${candidates.join('\n')}`)
}

/** Same as above, for the optional declaration-file build. */
function findTsc() {
  const candidates = [
    new URL('../node_modules/typescript/bin/tsc', import.meta.url),
    new URL('../../dsh-magica-spellbook/node_modules/typescript/bin/tsc', import.meta.url),
  ].map(url => fileURLToPath(url))
  for (const candidate of candidates) if (existsSync(candidate)) return candidate
  return undefined
}

function run(label, args, optional = false) {
  const result = spawnSync(process.execPath, args, { stdio: 'inherit' })
  if (result.error !== undefined) {
    if (optional) {
      console.warn(`[build] ${label}: skipped (${String(result.error)})`)
      return
    }
    throw result.error
  }
  if (result.status !== 0) {
    const message = `[build] ${label} exited with ${String(result.status)}`
    if (optional) {
      console.warn(`${message}; continuing`)
      return
    }
    throw new Error(message)
  }
}

const esbuild = findEsbuild()

// ① Host half
run('host bundle', [
  esbuild,
  'src/index.ts',
  '--bundle',
  '--format=esm',
  '--platform=node',
  '--target=node22',
  '--minify',
  '--legal-comments=none',
  '--outfile=lib/index.js',
  // Types/values shared with the host are never bundled; this package's host side actually has
  // only type-only imports, and this rule prevents accidentally adding runtime dependencies later.
  '--external:@deepseek-ai/*',
])

// ② Client half (closure factory)
run('client bundle', [
  esbuild,
  'src/client.ts',
  '--bundle',
  '--format=cjs',
  '--platform=browser',
  '--target=es2022',
  '--jsx=automatic',
  '--minify',
  '--legal-comments=none',
  '--outfile=lib/client.js',
  `--banner:js=${CLIENT_BANNER}`,
  `--footer:js=${CLIENT_FOOTER}`,
  // All three defines are required: the CJS output has no import.meta, and dual-mode libraries probe it.
  '--define:process.env.NODE_ENV="production"',
  '--define:import.meta.env.MODE="production"',
  '--define:import.meta.env="{\\"MODE\\":\\"production\\"}"',
  ...CLIENT_EXTERNALS.flatMap(name => [`--external:${name}`]),
])

// ③ Declaration files (optional: skipped when typescript is not installed locally; runtime artifacts are unaffected)
const tsc = findTsc()
if (tsc === undefined) {
  console.warn('[build] typescript not found; skipping lib/types (runtime artifacts are complete)')
} else {
  run('dts', [tsc, '-p', 'tsconfig.dts.json'], true)
}

// ④ Cleanup: `lib/` must not contain `*.js.map` (including historical leftovers and esbuild's default behavior)
function dropSourcemaps() {
  if (!existsSync(LIB_DIR)) return
  for (const name of readdirSync(LIB_DIR)) {
    if (!name.endsWith('.js.map')) continue
    rmSync(new URL(`../lib/${name}`, import.meta.url), { force: true })
    console.log(`[build] removed lib/${name}`)
  }
}
dropSourcemaps()

console.log('[build] done: lib/index.js, lib/client.js')
