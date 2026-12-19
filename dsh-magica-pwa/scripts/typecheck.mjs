/**
 * Type check: `tsc --noEmit`. Requires `pnpm install` first to get the real dsh types.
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
