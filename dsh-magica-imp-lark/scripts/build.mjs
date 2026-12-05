/**
 * 构建：host 入口 → `lib/index.js`；client 半侧 → `lib/client.js`（loader 包装 CJS）。
 */
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

import { PKG_ROOT, esbuildBin } from './deps.mjs'

const LIB = join(PKG_ROOT, 'lib')
rmSync(LIB, { recursive: true, force: true })
mkdirSync(LIB, { recursive: true })

function run(label, args) {
  const result = spawnSync(process.execPath, args, { stdio: 'inherit', cwd: PKG_ROOT })
  if (result.error !== undefined) throw result.error
  if (result.status !== 0) throw new Error(`[build] ${label} exited with ${String(result.status)}`)
}

run('host', [
  esbuildBin(),
  join(PKG_ROOT, 'src', 'index.ts'),
  '--bundle',
  '--format=esm',
  '--platform=node',
  '--target=node22',
  '--minify',
  '--legal-comments=none',
  `--outfile=${join(LIB, 'index.js')}`,
  '--external:@deepseek-ai/*',
  '--external:@meiyukichan/dsh-magica-spellbook',
  '--external:@larksuiteoapi/node-sdk',
  '--external:qrcode',
  '--log-level=warning',
])

const bundle = join(LIB, 'client.bundle.mjs')
run('client', [
  esbuildBin(),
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
const banner = 'window.__ModuleLoader__.load({ id: "@meiyukichan/dsh-magica-imp-lark", factory: (require) => {\nvar module = { exports: {} }; var exports = module.exports;\n'
const footer = '\nreturn module.exports; } });\n'
const body = readFileSync(bundle, 'utf8')
rmSync(bundle, { force: true })
writeFileSync(join(LIB, 'client.js'), `${banner}${body}${footer}`, 'utf8')

// `lib/types/**`: `package.json` 的 `types` / `exports["."].types` 指向它。本包的 client 半侧
// 不在 tsconfig 的检查范围（依赖 shell 注入的基线模块），所以只导出 host 入口的声明。
run('declarations', [join(PKG_ROOT, 'node_modules/typescript/bin/tsc'), '-p', 'tsconfig.dts.json'])
if (!existsSync(join(LIB, 'types', 'index.d.ts'))) throw new Error('[build] 没生成 lib/types/index.d.ts')

console.log('[build] lib/index.js')
console.log('[build] lib/client.js')
console.log('[build] lib/types/index.d.ts')
