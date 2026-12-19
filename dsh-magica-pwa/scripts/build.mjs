/**
 * Build:
 * 1. esbuild compiles host `lib/index.js` + client `lib/client.js` (closure factory, no sourcemap);
 * 2. run `cargo build --release` in `rust/`;
 * 3. copy the exe to `build/DeepSeek Harness Pwa.exe` and the desktop;
 * 4. clear `lib/` and `build/` before building.
 *
 * Artifact contract (AGENTS.md sections 1.1 / 1.4): `lib/` may only contain `index.js`, `client.js`, and `lib/types/**`.
 * @module dsh-magica-pwa/scripts/build
 */
import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { homedir } from 'node:os'
import { join } from 'node:path'

import { PKG_ROOT, esbuildBin, tscBin } from './deps.mjs'

const PKG = '@meiyukichan/dsh-magica-pwa'
const EXE_NAME = 'DeepSeek Harness Pwa.exe'
const LIB = join(PKG_ROOT, 'lib')
const BUILD = join(PKG_ROOT, 'build')
const RUST = join(PKG_ROOT, 'rust')

/** Platform module list (do not add or remove): these specifiers are injected by the shell and are not bundled. */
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

function run(label, command, args, cwd = PKG_ROOT) {
  const result = spawnSync(command, args, { stdio: 'inherit', cwd })
  if (result.error !== undefined) {
    throw new Error(`[build] ${label} 启动失败：${result.error.message}`)
  }
  if (result.status !== 0) {
    throw new Error(`[build] ${label} 退出码 ${String(result.status)}`)
  }
}

function clean() {
  for (const target of [LIB, BUILD]) {
    if (existsSync(target)) rmSync(target, { recursive: true, force: true })
  }
  mkdirSync(LIB, { recursive: true })
  mkdirSync(BUILD, { recursive: true })
}

function buildHost(esbuild) {
  run('host bundle', process.execPath, [
    esbuild,
    join(PKG_ROOT, 'src', 'index.ts'),
    '--bundle',
    '--format=esm',
    '--platform=node',
    '--target=node22',
    '--minify',
    '--legal-comments=none',
    `--outfile=${join(LIB, 'index.js')}`,
    '--external:@deepseek-ai/*',
    // Share the logger instance with the host: dynamically import the profile's copy instead of inlining a second one.
    '--external:@meiyukichan/dsh-magica-spellbook',
    '--log-level=warning',
  ])
}

function buildClient(esbuild) {
  run('client bundle', process.execPath, [
    esbuild,
    join(PKG_ROOT, 'src', 'client', 'index.ts'),
    '--bundle',
    '--format=cjs',
    '--platform=browser',
    '--target=es2022',
    '--jsx=automatic',
    '--minify',
    '--legal-comments=none',
    `--outfile=${join(LIB, 'client.js')}`,
    ...CLIENT_EXTERNALS.map(specifier => `--external:${specifier}`),
    `--banner:js=${CLIENT_BANNER}`,
    `--footer:js=${CLIENT_FOOTER}`,
    '--define:process.env.NODE_ENV="production"',
    '--define:import.meta.env.MODE="production"',
    '--define:import.meta.env={"MODE":"production"}',
    '--log-level=warning',
  ])
}

function declarations() {
  const tsc = tscBin()
  run('dts', process.execPath, [tsc, '-p', join(PKG_ROOT, 'tsconfig.dts.json')])
  if (!existsSync(join(LIB, 'types', 'index.d.ts'))) {
    throw new Error('[build] 没生成 lib/types/index.d.ts')
  }
}

function cargoBuild() {
  run('cargo build --release', 'cargo', ['build', '--release'], RUST)
}

function copyExecutables() {
  const release = join(RUST, 'target', 'release', 'dsh-magica-pwa.exe')
  if (!existsSync(release)) throw new Error(`[build] 找不到 Rust 产物：${release}`)

  const localExe = join(BUILD, EXE_NAME)
  copyFileSync(release, localExe)

  const desktopDir = join(process.env.USERPROFILE ?? homedir(), 'Desktop')
  const desktopExe = join(desktopDir, EXE_NAME)
  try {
    mkdirSync(desktopDir, { recursive: true })
    copyFileSync(localExe, desktopExe)
  } catch (error) {
    const code = error !== null && typeof error === 'object' && 'code' in error ? String(error.code) : ''
    const busy = code === 'EBUSY' || code === 'EPERM' || code === 'EACCES'
    const hint = busy
      ? `桌面上的 ${EXE_NAME} 可能正在运行或被占用，请先关闭正在运行的 DeepSeek Harness Pwa 后重试。`
      : '请检查桌面目录是否存在且可写。'
    const detail = error instanceof Error ? error.message : String(error)
    throw new Error(`[build] 无法复制桌面壳到 ${desktopExe}\n[build] ${hint}\n[build] ${code === '' ? detail : `${code}: ${detail}`}`)
  }

  console.log(`[build] ${EXE_NAME}: ${localExe}`)
  console.log(`[build] 桌面已更新: ${desktopExe}`)
}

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

function build() {
  clean()
  const esbuild = esbuildBin()
  buildHost(esbuild)
  buildClient(esbuild)
  declarations()
  cargoBuild()
  copyExecutables()
  assertShape()
  const size = name => `${(statSync(join(LIB, name)).size / 1024).toFixed(1)} KiB`
  console.log(`[build] lib/index.js  ${size('index.js')}`)
  console.log(`[build] lib/client.js ${size('client.js')}`)
  console.log('[build] done')
}

try {
  build()
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error))
  process.exitCode = 1
}
