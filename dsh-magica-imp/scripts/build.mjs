/**
 * 构建：类型声明 `lib/types/**` + **只含常量的** `lib/index.js`。
 *
 * 为什么不是空 js：`IMP_SDK_VERSION` 这类常量是运行时值，接入方 `import { IMP_SDK_VERSION }`
 * 时必须真的能取到。常量无状态，重复副本没有副作用——这与「把实现放进 SDK」是两件事。
 *
 * 契约（AGENTS.md 一.1）：`lib/` 只有 `index.js` 与 `types/`，**不产出 `*.js.map`**。
 *
 * @module dsh-magica-imp-sdk/scripts/build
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

/** 断言 `lib/` 的产物形状。 */
function assertShape() {
  const entries = readdirSync(LIB).sort()
  const allowed = new Set(['index.js', 'types'])
  const unexpected = entries.filter(name => !allowed.has(name))
  if (unexpected.length > 0) throw new Error(`[build] lib/ 里出现多余产物：${unexpected.join(', ')}`)
  if (!existsSync(join(LIB, 'types', 'index.d.ts'))) throw new Error('[build] 没生成 lib/types/index.d.ts')
}

cleanup()
// 常量：真实的运行时产物（只有常量，没有实现）。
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
// 类型：只有声明。
run('declarations', [tscBin(), '-p', 'tsconfig.dts.json'])
assertShape()

const size = name => `${(statSync(join(LIB, name)).size / 1024).toFixed(1)} KiB`
const constants = readFileSync(join(LIB, 'index.js'), 'utf8').trim()
console.log(`[build] lib/index.js ${size('index.js')}（常量：${constants.slice(0, 60)}）`)
