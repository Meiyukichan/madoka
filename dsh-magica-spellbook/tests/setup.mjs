/**
 * Global isolation for test processes: **never write to the real `~/.dsh`**.
 *
 * Why it is needed: when `dshHomePath` is unavailable, spellbook's diagnostic log falls back to `$DSH_HOME` and then to
 * `~/.dsh`. When unit tests import these modules directly and trigger fail-fast questions/approvals, they would write
 * `logs/…` into the user's real home (production incident: `~/.dsh/logs/dsh-magica-spellbook/questions/` 11.9 KB).
 *
 * Note: **unconditionally overwritten**. On this machine `DSH_HOME` is already set globally (pointing at the real
 * home), so a "only change it when unset" approach would not work at all.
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
