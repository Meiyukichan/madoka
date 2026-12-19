#!/usr/bin/env node
/**
 * SDK saturation entry (real run): **start a local service first, then hit every endpoint and every composite method with the SDK**.
 *
 * Usage:
 *   node scripts/sdk-saturate.mjs                  # starts its own local service (random port / temp dir)
 *   node scripts/sdk-saturate.mjs --verbose        # print each assertion
 *   node scripts/sdk-saturate.mjs --url <baseUrl>  # target an already-deployed service (third-party implementation acceptance; skips shutdown and credential-file cases)
 *
 * Prerequisite: `lib-tests/` is compiled (`pnpm pretest` or `tsc -p tsconfig.tests.json`).
 * Exit codes: 0 = all green; 1 = assertion failures or uncovered endpoints; 2 = not compiled.
 */
import { existsSync } from 'node:fs'
import { pathToFileURL } from 'node:url'
import { resolve } from 'node:path'

const argv = process.argv.slice(2)
const verbose = argv.includes('--verbose')
const urlIndex = argv.indexOf('--url')
const baseUrl = urlIndex >= 0 ? argv[urlIndex + 1] : undefined

const compiled = resolve('lib-tests/tests/sdk-saturate.js')
if (!existsSync(compiled)) {
  console.error('找不到 lib-tests/tests/sdk-saturate.js —— 先编译：')
  console.error('  node ./node_modules/typescript/bin/tsc -p tsconfig.tests.json')
  process.exit(2)
}

const mod = await import(pathToFileURL(compiled).href)

console.log('SDK 饱和测试')
console.log(`  目标：${baseUrl === undefined ? '本地自起服务（随机端口）' : baseUrl}`)
console.log('')

const started = Date.now()
let report
try {
  report = await mod.runSaturation({ baseUrl, verbose })
} catch (err) {
  console.error('饱和测试异常中止：', err)
  process.exit(1)
}

console.log(mod.formatReport(report, verbose))
console.log(`  用时：${Date.now() - started} ms`)
process.exit(report.ok ? 0 : 1)
