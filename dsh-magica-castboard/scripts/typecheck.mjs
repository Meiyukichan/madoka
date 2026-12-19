/**
 * Type check: `tsc --noEmit`, preferring this package's typescript, then sibling packages.
 *
 * Relies on the real `@deepseek-ai/dsh-*` types (peerDependencies), so **pnpm install first**.
 * That is deliberate: type checking without dependencies installed means fooling yourself with any.
 * @module dsh-magica-castboard/scripts/typecheck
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