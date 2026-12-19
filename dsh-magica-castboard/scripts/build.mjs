/**
 * Build: two entries → `lib/index.js` (host, ESM) + `lib/client.js` (client, closure factory).
 *
 * Contract (AGENTS.md sections 1.1 / 1.4):
 * - `lib/` may only contain `index.js`, `client.js`, and `lib/types/**`; **no `*.js.map`**.
 * - The client's bare imports may only use the 9 specifiers in the platform module table;
 *   everything else is bundled.
 * - The client must be a `window.__ModuleLoader__.load({ id, factory })` closure factory;
 *   intro/footer are mandatory.
 *
 * Implementation: invoke the esbuild CLI directly (`spawnSync` + `stdio:'inherit'`), not the JS API
 * — the latter spawns pipe subprocesses in the restricted sandbox and hits EPERM.
 * @module dsh-magica-castboard/scripts/build
 */
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { join } from 'node:path'

import { PKG_ROOT, REPO_ROOT, esbuildBin, findInPackages } from './deps.mjs'

const PKG = '@meiyukichan/dsh-magica-castboard'
const LIB = join(PKG_ROOT, 'lib')

/** Platform module table (fixed): the shell injects these specifiers, so they are not bundled. */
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

/**
 * Component library entry: prefer this package's node_modules (published form), otherwise
 * point at a sibling package's source (workspace dev form).
 * The component library is not a plugin and has no client bundle, so in dev we compile its TS
 * source straight into our bundle.
 */
// teamwork is published: use the package export directly (`./client` points at its source, which esbuild compiles)

const CLIENT_BANNER = [
  `window.__ModuleLoader__.load({ id: ${JSON.stringify(PKG)}, factory: (require) => {`,
  'var module = { exports: {} }; var exports = module.exports;',
].join('\n')
const CLIENT_FOOTER = 'return module.exports; } });'

function run(label, args) {
  const result = spawnSync(process.execPath, args, { stdio: 'inherit', cwd: PKG_ROOT })
  if (result.error !== undefined) throw result.error
  if (result.status !== 0) throw new Error(`[build] ${label} exited with ${String(result.status)}`)
}

function buildHost(bin) {
  run('host', [
    bin,
    join(PKG_ROOT, 'src', 'index.ts'),
    '--bundle',
    '--format=esm',
    '--platform=node',
    '--target=node22',
    '--minify',
    '--legal-comments=none',
    `--outfile=${join(LIB, 'index.js')}`,
    '--external:@deepseek-ai/*',
    // Keep runtime dependencies external: a dynamic import must get the host's copy
    // (otherwise it would be inlined as a second duplicate).
    '--external:@meiyukichan/dsh-magica-spellbook',
    '--external:@meiyukichan/dsh-magica-teamwork',
    '--log-level=warning',
  ])
}

function buildClient(bin) {
  run('client', [
    bin,
    join(PKG_ROOT, 'src', 'client', 'index.ts'),
    '--bundle',
    '--format=cjs',
    '--platform=browser',
    '--target=chrome120',
    '--minify',
    '--legal-comments=none',
    '--jsx=automatic',
    '--loader:.tsx=tsx',
    `--outfile=${join(LIB, 'client.js')}`,
    ...CLIENT_EXTERNALS.map(specifier => `--external:${specifier}`),
    `--banner:js=${CLIENT_BANNER}`,
    `--footer:js=${CLIENT_FOOTER}`,
    '--log-level=warning',
  ])
}

/** Generate `lib/types/**`: package.json's types / exports["."].types depend on it. */
function declarations() {
  const result = spawnSync(process.execPath, [join(PKG_ROOT, 'node_modules/typescript/bin/tsc'), '-p', 'tsconfig.dts.json'], {
    stdio: 'inherit',
    cwd: PKG_ROOT,
  })
  if (result.error !== undefined) throw result.error
  if ((result.status ?? 1) !== 0) throw new Error('[build] declarations exited with ' + String(result.status))
  if (!existsSync(join(LIB, 'types', 'index.d.ts'))) throw new Error('[build] 没生成 lib/types/index.d.ts')
}

function cleanup() {
  if (existsSync(LIB)) rmSync(LIB, { recursive: true, force: true })
  mkdirSync(LIB, { recursive: true })
}

/** Assert the shape of `lib/`: only index.js / client.js (plus a future types/ dir). */
function assertShape() {
  const entries = readdirSync(LIB).sort()
  const allowed = new Set(['index.js', 'client.js', 'types'])
  const unexpected = entries.filter(name => !allowed.has(name))
  if (unexpected.length > 0) throw new Error(`[build] lib/ 里出现多余产物：${unexpected.join(', ')}`)
  for (const required of ['index.js', 'client.js']) {
    if (!existsSync(join(LIB, required))) throw new Error(`[build] 缺少 ${required}`)
  }
  const client = readFileSync(join(LIB, 'client.js'), 'utf8')
  if (!client.startsWith('window.__ModuleLoader__.load(')) throw new Error('[build] client.js 缺少闭包工厂 banner')
  if (!client.trimEnd().endsWith('return module.exports; } });')) throw new Error('[build] client.js 缺少 footer')
}

const bin = esbuildBin()
cleanup()
buildHost(bin)
buildClient(bin)
declarations()
assertShape()

const size = name => `${(statSync(join(LIB, name)).size / 1024).toFixed(1)} KiB`
console.log(`[build] lib/index.js  ${size('index.js')}`)
console.log(`[build] lib/client.js ${size('client.js')}`)
