/**
 * Atomic write and JSON read unit tests: this is the foundation of the whole storage layer, and
 * three behaviors must be pinned — overwriting never produces a partial file, `wx` never
 * overwrites, and reading a corrupt file does not throw.
 */
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, it } from 'node:test'
import assert from 'node:assert/strict'

import {
  backupCorrupt,
  createFileExclusive,
  readJson,
  writeFileAtomic,
  writeJsonAtomic,
} from '../../../src/host/imp/storage/atomic.ts'

let dir: string

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'imp-atomic-'))
})

afterEach(() => {
  rmSync(dir, { recursive: true, force: true })
})

describe('writeFileAtomic', () => {
  it('writes content and leaves no tmp file', () => {
    const file = join(dir, 'a.txt')
    writeFileAtomic(file, 'hello')
    assert.equal(readFileSync(file, 'utf8'), 'hello')
    assert.deepEqual(readdirSync(dir), ['a.txt'])
  })

  it('overwrites atomically', () => {
    const file = join(dir, 'a.txt')
    writeFileAtomic(file, 'one')
    writeFileAtomic(file, 'two')
    assert.equal(readFileSync(file, 'utf8'), 'two')
  })

  it('creates missing parent directories', () => {
    const file = join(dir, 'nested', 'deep', 'a.txt')
    writeFileAtomic(file, 'x')
    assert.equal(readFileSync(file, 'utf8'), 'x')
  })
})

describe('writeJsonAtomic / readJson', () => {
  it('round-trips JSON', () => {
    const file = join(dir, 'a.json')
    writeJsonAtomic(file, { version: 1, apps: {} })
    const result = readJson<{ version: number }>(file)
    assert.equal(result.ok, true)
    if (result.ok) assert.equal(result.value.version, 1)
  })

  it('reports missing separately from invalid', () => {
    assert.deepEqual(readJson(join(dir, 'nope.json')), { ok: false, reason: 'missing' })

    const bad = join(dir, 'bad.json')
    writeFileSync(bad, '{ nope', 'utf8')
    const result = readJson(bad)
    assert.equal(result.ok, false)
    if (!result.ok) assert.equal(result.reason, 'invalid')
  })
})

describe('createFileExclusive', () => {
  it('creates once and never overwrites', () => {
    const file = join(dir, 't.json')
    assert.equal(createFileExclusive(file, '{"a":1}'), true)
    assert.equal(createFileExclusive(file, '{"a":2}'), false)
    assert.equal(readFileSync(file, 'utf8'), '{"a":1}')
  })
})

describe('backupCorrupt', () => {
  it('moves the file aside and returns the new path', () => {
    const file = join(dir, 'x.json')
    writeFileSync(file, 'broken', 'utf8')
    const backup = backupCorrupt(file, 123)
    assert.equal(backup, `${file}.corrupt-123`)
    assert.equal(readFileSync(backup as string, 'utf8'), 'broken')
  })

  it('returns undefined when the file is missing', () => {
    assert.equal(backupCorrupt(join(dir, 'missing.json'), 1), undefined)
  })
})
