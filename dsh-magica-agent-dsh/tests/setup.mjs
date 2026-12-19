/**
 * Global isolation for the test process: **never write to the real `~/.dsh`**.
 *
 * Why needed: when `dshHomePath` is unavailable, spellbook's diagnostic log falls back to `$DSH_HOME`,
 * then to `~/.dsh`. Unit tests import these modules directly and trigger fail-fast questions/approvals,
 * which would write `logs/…` into the user's real home (real incident: `~/.dsh/logs/dsh-magica-spellbook/questions/` 11.9 KB).
 *
 * Note: **unconditionally override**. On this machine `DSH_HOME` is already globally set (pointing to the real
 * home), so "only change it if unset" would not work at all.
 *
 * Usage: `node --import ./tests/setup.mjs --test …` (see the `test` script in package.json).
 *
 * @module dsh-magica-spellbook/tests/setup
 */

import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const home = mkdtempSync(join(tmpdir(), 'spellbook-test-home-'))
process.env['DSH_HOME'] = home
console.log(`[tests] DSH_HOME → ${home}`)
