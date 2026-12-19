/** Type-check: source + tests + scripts. */
import { spawnSync } from 'node:child_process'
import { join } from 'node:path'

import { PKG_ROOT, tscBin } from './deps.mjs'

const result = spawnSync(process.execPath, [tscBin(), '-p', 'tsconfig.json', '--noEmit'], {
  stdio: 'inherit',
  cwd: PKG_ROOT,
})
if (result.error !== undefined) throw result.error
process.exit(result.status ?? 1)
