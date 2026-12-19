/**
 * Output contract verification: `pnpm verify`.
 *
 * Six assertions (see `docs/design/00-overview.zh.md` §3.6):
 * 1. `lib/` contains exactly two `.js` files;
 * 2. both files are minified (few lines, no 4-space-indented code lines);
 * 3. `lib/index.js` has zero runtime `@deepseek-ai/*` imports;
 * 4. bare imports in `lib/client.js` are only on the platform allowlist;
 * 5. `undici` still appears as `require(...)`/dynamic form (proving laziness was not inlined);
 * 6. all `exports` target files exist.
 *
 * @module dsh-magica-spellbook/scripts/verify
 */

import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'

const PLATFORM_MODULES = new Set([
  'react',
  'react/jsx-runtime',
  'react-dom',
  'react-dom/client',
  '@deepseek-ai/cordis',
  '@deepseek-ai/dsh-client-store',
  '@deepseek-ai/dsh-client-ui-slots',
  '@deepseek-ai/dsh-client-ui-primitives',
  '@deepseek-ai/dsh-client-ui-dockkit',
])

const failures = []

function check(condition, message) {
  if (!condition) failures.push(message)
}

const libFiles = existsSync('lib') ? readdirSync('lib') : []
const jsFiles = libFiles.filter((name) => name.endsWith('.js')).sort()
const EXPECTED_JS = ['agent.js', 'client.js', 'index.js']
check(
  jsFiles.length === EXPECTED_JS.length && jsFiles.every((name, index) => name === EXPECTED_JS[index]),
  `lib/ 必须恰好有 ${EXPECTED_JS.join(' / ')} 三个 JS，实际: ${JSON.stringify(jsFiles)}`,
)

function readIfExists(path) {
  return existsSync(path) ? readFileSync(path, 'utf8') : ''
}

const host = readIfExists(join('lib', 'index.js'))
const client = readIfExists(join('lib', 'client.js'))

check(host !== '', 'lib/index.js 不存在或为空')
check(client !== '', 'lib/client.js 不存在或为空')

for (const [name, text] of [
  ['index.js', host],
  ['client.js', client],
]) {
  const lines = text.split('\n').filter((line) => line.trim() !== '')
  check(lines.length <= 40, `${name} 疑似未压缩：${lines.length} 个非空行`)
  const indented = lines.filter((line) => /^ {4}\S/.test(line)).length
  check(indented === 0, `${name} 疑似未压缩：${indented} 行有 4 空格缩进`)
}

const dshImport = /(?:from\s*|import\s*\(|require\()\s*["']@deepseek-ai\//
check(!dshImport.test(host), 'lib/index.js 出现了运行时 @deepseek-ai/* 导入')

const specifiers = new Set()
for (const match of client.matchAll(/(?:from|import|require)\s*\(?\s*["']([^"']+)["']/g)) {
  const specifier = match[1]
  if (specifier === undefined) continue
  if (specifier.startsWith('./') || specifier.startsWith('../')) continue
  specifiers.add(specifier)
}
for (const specifier of specifiers) {
  const base = specifier.startsWith('@')
    ? specifier.split('/').slice(0, 2).join('/')
    : specifier.split('/')[0]
  check(
    PLATFORM_MODULES.has(specifier) || PLATFORM_MODULES.has(base ?? ''),
    `lib/client.js 出现平台白名单之外的裸 import: ${specifier}`,
  )
}

check(
  host.includes('createRequire') && /["']undici["']/.test(host),
  'lib/index.js 丢失了 undici 的惰性加载点（createRequire + "undici" 至少应各出现一次）',
)

const manifest = JSON.parse(readFileSync('package.json', 'utf8'))
for (const [key, target] of Object.entries(manifest.exports ?? {})) {
  const path = typeof target === 'string' ? target : (target.import ?? target.default)
  if (typeof path !== 'string') {
    failures.push(`exports["${key}"] 缺少目标`)
    continue
  }
  check(existsSync(path), `exports["${key}"] 目标不存在: ${path}`)
}

// Symbols declared in d.ts that were once absent from the output because an intermediate index forgot to re-export
// (diff "ghost declarations" x10). This guard makes removing a re-export fail the build immediately, instead of
// letting consumers import undefined.
const DECLARED_EXPORTS = {
  host: [
    'ensureWorkspace',
    'createEventLogger',
    'createJsonRouter',
    'createProxyFetch',
    'isLoopbackHost',
    'isTrustedHost',
  ],
  agent: [
    'ensureAgentExecutors',
    'getAgentExecutor',
    'registerAgentExecutor',
    'ensureAgentExecutor',
    'listAgentExecutors',
  ],
  client: [
    'pickDisplayText',
    'currentLang',
    'parseRecommended',
    'carrierKey',
    'claim',
    'InteractionRegistry',
    'serviceOf',
  ],
}
for (const [side, names] of Object.entries(DECLARED_EXPORTS)) {
  const text = side === 'host' ? host : side === 'agent' ? readIfExists(join('lib', 'agent.js')) : client
  const file = side === 'host' ? 'lib/index.js' : side === 'agent' ? 'lib/agent.js' : 'lib/client.js'
  for (const name of names) {
    check(text.includes(name), `${file} 缺少已声明导出: ${name}`)
  }
}

if (failures.length > 0) {
  console.error('verify 失败:')
  for (const failure of failures) console.error(` - ${failure}`)
  process.exit(1)
}
console.log('verify 通过: lib 三个压缩 JS / 零 dsh 运行时导入 / client 裸 import 均在白名单 / undici 仍惰性')
