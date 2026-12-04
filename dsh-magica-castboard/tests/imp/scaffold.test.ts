/**
 * scaffold 同步的单测：落盘一次、幂等、元数据不复制。
 */
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, it } from 'node:test'
import assert from 'node:assert/strict'

import { copyScaffoldContent, listScaffoldFiles, syncScaffold } from '../../src/host/imp/scaffold.ts'
import { ensureDir } from '../../src/host/imp/storage/atomic.ts'

const PKG_SCAFFOLD = join(import.meta.dirname, '..', '..', 'resources', 'assistant-scaffold')

let root: string

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'imp-scaffold-'))
})

afterEach(() => {
  rmSync(root, { recursive: true, force: true })
})

describe('syncScaffold', () => {
  it('writes every file once, then skips unchanged content', () => {
    const target = join(root, 'scaffold')
    ensureDir(target)

    const first = syncScaffold(PKG_SCAFFOLD, root, target)
    assert.ok(first.written > 0)
    assert.equal(readFileSync(join(target, '.version'), 'utf8').trim(), '1')

    const second = syncScaffold(PKG_SCAFFOLD, root, target)
    assert.equal(second.written, 0)
    assert.ok(second.skipped > 0)
  })

  it('rewrites a file whose content drifted', () => {
    const target = join(root, 'scaffold')
    ensureDir(target)
    syncScaffold(PKG_SCAFFOLD, root, target)

    writeFileSync(join(target, 'index.md'), 'tampered', 'utf8')
    const result = syncScaffold(PKG_SCAFFOLD, root, target)
    assert.equal(result.written, 1)
    assert.notEqual(readFileSync(join(target, 'index.md'), 'utf8'), 'tampered')
  })
})

describe('scaffold content', () => {
  it('keeps guidance in comments so injection stays small', async () => {
    const { readFileSync } = await import('node:fs')
    const character = readFileSync(join(PKG_SCAFFOLD, 'persona', 'character.md'), 'utf8')
    assert.ok(character.includes('<!--'))
    const { stripComments } = await import('../../src/host/imp/context/persona-source.ts')
    const injected = stripComments(character)
    assert.ok(!injected.includes('<!--'))
    assert.ok(injected.length < character.length)
    assert.ok(injected.length <= 350)
  })
})

describe('copyScaffoldContent', () => {
  it('copies content files but not meta templates', () => {
    const scaffold = join(root, 'scaffold')
    const app = join(root, 'app')
    ensureDir(scaffold)
    ensureDir(app)
    syncScaffold(PKG_SCAFFOLD, root, scaffold)

    const copied = copyScaffoldContent(scaffold, app)
    assert.ok(copied.includes('index.md'))
    assert.equal(existsSync(join(app, 'persona', 'discipline.md')), true)
    assert.equal(existsSync(join(app, 'memory', 'topics', '_template.md')), false)
    assert.equal(existsSync(join(app, '.version')), false)
  })

  it('never overwrites an existing file', () => {
    const scaffold = join(root, 'scaffold')
    const app = join(root, 'app')
    ensureDir(scaffold)
    ensureDir(app)
    syncScaffold(PKG_SCAFFOLD, root, scaffold)
    copyScaffoldContent(scaffold, app)
    writeFileSync(join(app, 'index.md'), 'mine', 'utf8')

    copyScaffoldContent(scaffold, app)
    assert.equal(readFileSync(join(app, 'index.md'), 'utf8'), 'mine')
  })

  it('lists every scaffold file', () => {
    const files = listScaffoldFiles(PKG_SCAFFOLD)
    assert.ok(files.includes('index.md'))
    assert.ok(files.includes('persona/relationships/_template.md'))
  })
})
