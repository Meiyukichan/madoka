/**
 * 清掉插件构建产物（lib / build）；不碰 rust/target（cargo 自己的增量缓存）。
 * @module dsh-magica-pwa/scripts/clean
 */
import { existsSync, rmSync } from 'node:fs'
import { join } from 'node:path'

import { PKG_ROOT } from './deps.mjs'

for (const relative of ['lib', 'build']) {
  const target = join(PKG_ROOT, relative)
  if (existsSync(target)) {
    rmSync(target, { recursive: true, force: true })
    console.log(`[clean] removed ${relative}/`)
  }
}
