/**
 * Build: type declarations `lib/types/**` + a **constants-only** `lib/index.js`.
 *
 * Why not an empty js: constants like `IMP_SDK_VERSION` are runtime values, and access plugins must actually get
 * them from `import { IMP_SDK_VERSION }`. Constants are stateless, so duplicate copies have no side effects — that is
 * different from "putting the implementation into the SDK".
 *
 * Contract (AGENTS.md section 1.1): `lib/` contains only `index.js` and `types/`, and **no `*.js.map`**.
 *
 * @module dsh-magica-imp/scripts/build
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { join } from 'node:path'

import { PKG_ROOT, esbuildBin, tscBin } from './deps.mjs'

const LIB = join(PKG_ROOT, 'lib')

function run(label, args) {
  const result = spawnSync(process.execPath, args, { stdio: 'inherit', cwd: PKG_ROOT })
  if (result.error !== undefined) throw result.error
  if (result.status !== 0) throw new Error(`[build] ${label} exited with ${String(result.status)}`)
}

function cleanup() {
  if (existsSync(LIB)) rmSync(LIB, { recursive: true, force: true })
  mkdirSync(LIB, { recursive: true })
}

/** Assert the shape of the `lib/` output. */
function assertShape() {
  const entries = readdirSync(LIB).sort()
  const allowed = new Set(['index.js', 'types'])
  const unexpected = entries.filter(name => !allowed.has(name))
  if (unexpected.length > 0) throw new Error(`[build] lib/ 里出现多余产物：${unexpected.join(', ')}`)
  if (!existsSync(join(LIB, 'types', 'index.d.ts'))) throw new Error('[build] 没生成 lib/types/index.d.ts')
}

cleanup()
// Constants: the real runtime output (constants only, no implementation).
run('constants', [
  esbuildBin(),
  join(PKG_ROOT, 'src', 'index.ts'),
  '--bundle',
  '--format=esm',
  '--platform=node',
  '--target=node22',
  '--minify',
  '--legal-comments=none',
  `--outfile=${join(LIB, 'index.js')}`,
  '--log-level=warning',
])
// Types: declarations only.
run('declarations', [tscBin(), '-p', 'tsconfig.dts.json'])
assertShape()

const size = name => `${(statSync(join(LIB, name)).size / 1024).toFixed(1)} KiB`
const constants = readFileSync(join(LIB, 'index.js'), 'utf8').trim()
console.log(`[build] lib/index.js ${size('index.js')}（常量：${constants.slice(0, 60)}）`)
