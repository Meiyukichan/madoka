/**
 * Cleanup **does not run**: this repository forbids deletion inside scripts.
 *
 * The file keeps its historical name but only produces a **dry-run report**: it lists the existing output files under
 * `lib/`, leaving any manual cleanup to a person. It never calls `rmSync` / `unlink` / `rmdir`.
 *
 * Why cleanup is unnecessary: `pnpm build` overwrites `lib/index.js`, `lib/client.js`, and `lib/types/**` directly
 * with esbuild/tsc; only renaming/deleting source files can leave stale declarations, which a person can handle.
 *
 * @module dsh-magica-spellbook/scripts/rm
 */

import { existsSync, readdirSync } from 'node:fs'
import { join } from 'node:path'

const targets = process.argv.slice(2)
if (targets.length === 0) {
  console.log('rm.mjs(dry-run): 用法 → node scripts/rm.mjs <dir>，只报告，不删除')
  process.exit(0)
}

for (const target of targets) {
  if (!existsSync(target)) {
    console.log(`rm.mjs(dry-run): ${target} 不存在，无需处理`)
    continue
  }
  let entries
  try {
    entries = readdirSync(target, { recursive: true })
  } catch (error) {
    console.log(`rm.mjs(dry-run): 无法读取 ${target}: ${String(error)}`)
    continue
  }
  console.log(`rm.mjs(dry-run): ${target} 下现有 ${entries.length} 项（未删除）：`)
  for (const entry of entries.slice(0, 40)) console.log(`  - ${join(target, String(entry))}`)
  if (entries.length > 40) console.log(`  … 其余 ${entries.length - 40} 项省略`)
}
console.log('rm.mjs(dry-run): 结束（本次没有删除任何文件）')
