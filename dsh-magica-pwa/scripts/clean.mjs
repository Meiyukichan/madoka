/**
 * Remove plugin build artifacts (lib / build); leave rust/target alone (cargo's own incremental cache).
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
