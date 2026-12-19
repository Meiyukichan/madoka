#!/usr/bin/env node
/**
 * **Delete the whole** "model listing … loaded N model(s)" log statement in
 * `@deepseek-ai/dsh-llm-deepseek` (the warn on failure is kept).
 *
 * ⚠️ Do not change it to `this.dependencies.debug(...)`: the dependency interface of that file
 * declares only `info` / `warn` (both consumers dsh-llm-deepseek-account / -api-key pass only
 * those), and calling `.debug` throws TypeError once "/models fetch succeeds", crashing the
 * session outright. So the whole statement is replaced with `void 0;` — no logging, and no
 * nonexistent method introduced.
 *
 * Why only the installed artifact can be patched: that line is emitted before the plugin applies
 * (the provider warms up the model list during initialization), and the plugin layer cannot catch
 * it; Cordis log levels are "verbosity" (ERROR=0/INFO=1/WARN=2/DEBUG=3) with no threshold that
 * suppresses only info while keeping warn.
 *
 * Usage:
 *   node scripts/patch-dsh-log.mjs            # patch (idempotent, auto-backup .bak-rune)
 *   node scripts/patch-dsh-log.mjs --restore  # restore the backup
 *
 * `npm i -g @deepseek-ai/dsh` upgrades overwrite this; just rerun after upgrading.
 */
import { execFileSync, execSync } from 'node:child_process'
import { copyFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

/** Match the "whole info call statement" (the template string contains no backticks). */
const CALL = /this\.dependencies\.info\(`model listing from[^`]*`\);/g
const SAFE = 'void 0;'

const restore = process.argv.includes('--restore')

function dshRoot() {
  try {
    const root = execSync('npm root -g', { encoding: 'utf8' }).trim()
    const candidate = join(root, '@deepseek-ai', 'dsh')
    return existsSync(candidate) ? candidate : undefined
  } catch {
    return undefined
  }
}

const root = dshRoot()
if (root === undefined) {
  console.error('找不到全局安装的 @deepseek-ai/dsh（npm root -g）')
  process.exit(1)
}
const target = join(root, 'node_modules', '@deepseek-ai', 'dsh-llm-deepseek', 'lib', 'index.js')
if (!existsSync(target)) {
  console.error('找不到目标文件: ' + target)
  process.exit(1)
}
const backup = `${target}.bak-rune`

if (restore) {
  if (!existsSync(backup)) {
    console.error('没有备份可还原: ' + backup)
    process.exit(1)
  }
  copyFileSync(backup, target)
  console.log('已还原: ' + target)
  process.exit(0)
}

const text = readFileSync(target, 'utf8')
if (text.includes('this.dependencies.debug(`model listing from')) {
  console.error('检测到之前那次危险补丁（.debug）。先跑 --restore 还原，再重跑本脚本。')
  process.exit(1)
}
if (!CALL.test(text)) {
  console.log('没有匹配到目标语句（可能已打过补丁，或 dsh 版本变了）')
  process.exit(0)
}
CALL.lastIndex = 0
if (!existsSync(backup)) copyFileSync(target, backup)
const next = text.replace(CALL, SAFE)
writeFileSync(target, next, 'utf8')

// Syntax self-check: restore immediately if the syntax is broken, so users don't find out after restarting
try {
  execFileSync(process.execPath, ['--check', target], { stdio: 'pipe' })
} catch (error) {
  copyFileSync(backup, target)
  console.error('补丁后语法检查失败，已自动还原：' + String(error).slice(0, 300))
  process.exit(1)
}

console.log('已删除 model listing 日志语句（失败时的 warn 保留）')
console.log('  目标: ' + target)
console.log('  备份: ' + backup)
console.log('重启 dsh 后生效；升级 dsh 后重跑本脚本。')
