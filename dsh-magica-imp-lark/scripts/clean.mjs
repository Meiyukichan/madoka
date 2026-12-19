/** Clean build outputs. */
import { existsSync, rmSync } from 'node:fs'
import { join } from 'node:path'

import { PKG_ROOT } from './deps.mjs'

const lib = join(PKG_ROOT, 'lib')
if (existsSync(lib)) rmSync(lib, { recursive: true, force: true })
