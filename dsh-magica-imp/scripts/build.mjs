/**
 * 构建：host 入口 → `lib/index.js`，声明 → `lib/types/**`。
 *
 * 契约（AGENTS.md 一.1）：
 * - `lib/` 只允许 `index.js`、`sdk.js` 与 `lib/types/**`；**不产出 `*.js.map`**。
 * - 运行时依赖保持 external：动态 import 才能拿到宿主那份，避免第二份副本。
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

function buildHost(bin, entry, outfile) {
  run('host', [
    bin,
    join(PKG_ROOT, 'src', entry),
    '--bundle',
    '--format=esm',
    '--platform=node',
    '--target=node22',
    '--minify',
    '--legal-comments=none',
    `--outfile=${join(LIB, outfile)}`,
    '--external:@deepseek-ai/*',
    '--external:@meiyukichan/dsh-magica-spellbook',
    '--external:@meiyukichan/dsh-magica-teamwork',
    '--log-level=warning',
  ])
}

/** client 半侧：loader 包装的 CJS 闭包工厂 → lib/client.js（externals 只留基线模块）。 */
function buildClient(bin) {
  const banner = `window.__ModuleLoader__.load({ id: "@meiyukichan/dsh-magica-imp", factory: (require) => {\nvar module = { exports: {} }; var exports = module.exports;\n`
  const footer = `\nreturn module.exports; } });\n`
  const bundle = join(LIB, 'client.bundle.mjs')
  run('client', [
    bin,
    join(PKG_ROOT, 'src', 'client', 'index.ts'),
    '--bundle',
    '--format=cjs',
    '--platform=browser',
    '--target=es2022',
    '--minify',
    '--legal-comments=none',
    `--outfile=${bundle}`,
    '--external:react',
    '--external:react/jsx-runtime',
    '--external:react-dom',
    '--external:@deepseek-ai/*',
    '--log-level=warning',
  ])
  const body = readFileSync(bundle, 'utf8')
  rmSync(bundle, { force: true })
  writeFileSync(join(LIB, 'client.js'), `${banner}${body}${footer}`, 'utf8')
}

function declarations() {
  run('declarations', [tscBin(), '-p', 'tsconfig.dts.json'])
  if (!existsSync(join(LIB, 'types', 'index.d.ts'))) throw new Error('[build] 没生成 lib/types/index.d.ts')
}

function cleanup() {
  if (existsSync(LIB)) rmSync(LIB, { recursive: true, force: true })
  mkdirSync(LIB, { recursive: true })
}

/** 断言 `lib/` 的产物形状。 */
function assertShape() {
  const entries = readdirSync(LIB).sort()
  const allowed = new Set(['index.js', 'sdk.js', 'client.js', 'types'])
  const unexpected = entries.filter(name => !allowed.has(name))
  if (unexpected.length > 0) throw new Error(`[build] lib/ 里出现多余产物：${unexpected.join(', ')}`)
  for (const required of ['index.js', 'sdk.js']) {
    if (!existsSync(join(LIB, required))) throw new Error(`[build] 缺少 ${required}`)
  }
}

const bin = esbuildBin()
cleanup()
buildHost(bin, 'index.ts', 'index.js')
buildHost(bin, 'sdk/index.ts', 'sdk.js')
buildClient(bin)
declarations()
assertShape()

const size = name => `${(statSync(join(LIB, name)).size / 1024).toFixed(1)} KiB`
console.log(`[build] lib/index.js ${size('index.js')}`)
console.log(`[build] lib/sdk.js   ${size('sdk.js')}`)
console.log(`[build] lib/client.js ${size('client.js')}`)
