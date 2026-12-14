/**
 * 类型检查：`tsc --noEmit`。需要先 `pnpm install` 拿到真实 dsh 类型。
 * @module dsh-magica-pwa/scripts/typecheck
 */
import { spawnSync } from 'node:child_process'
import { join } from 'node:path'

import { PKG_ROOT, tscBin } from './deps.mjs'

const result = spawnSync(process.execPath, [tscBin(), '-p', join(PKG_ROOT, 'tsconfig.json'), '--noEmit'], {
  stdio: 'inherit',
  cwd: PKG_ROOT,
})
if (result.error !== undefined) throw result.error
process.exit(result.status ?? 1)
