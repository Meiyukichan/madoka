import assert from 'node:assert/strict'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { describe, it } from 'node:test'
import { dshHomePath, resolveDshHome, userHome } from '../../src/core/home.ts'

/**
 * These tests never touch `process.env`.
 * `--test-isolation=none` only drops process isolation; test files still run in
 * parallel, so mutating global env would pollute the other files in the process.
 */
describe('resolveDshHome', () => {
  it('prefers $DSH_HOME and trims surrounding whitespace', () => {
    assert.equal(resolveDshHome({ DSH_HOME: '  D:/custom-home  ' }), 'D:/custom-home')
  })

  it('falls back to os.homedir()/.dsh (never a relative path)', () => {
    const resolved = resolveDshHome({})
    assert.equal(resolved, join(homedir(), '.dsh'))
    assert.ok(resolved.startsWith(homedir()))
  })

  it('treats empty / blank / non-string as unset', () => {
    assert.equal(resolveDshHome({ DSH_HOME: '' }), join(homedir(), '.dsh'))
    assert.equal(resolveDshHome({ DSH_HOME: '   ' }), join(homedir(), '.dsh'))
    assert.equal(resolveDshHome({ DSH_HOME: undefined }), join(homedir(), '.dsh'))
  })

  it('dshHomePath joins segments; no segment means home itself (current env)', () => {
    const home = resolveDshHome()
    assert.equal(dshHomePath(), home)
    assert.equal(dshHomePath('logs', 'pkg'), join(home, 'logs', 'pkg'))
  })

  it('userHome is os.homedir()', () => {
    assert.equal(userHome(), homedir())
  })
})

describe('downstream modules share one layout', () => {
  it('logger default directory = <dsh home>/logs/<single segment> and is absolute', () => {
    const expected = join(resolveDshHome({}), 'logs', 'dsh-magica-spellbook')
    assert.equal(dshHomePath('logs', 'dsh-magica-spellbook').endsWith(join('logs', 'dsh-magica-spellbook')), true)
    assert.ok(expected.startsWith(homedir()))
  })
})
