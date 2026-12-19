/**
 * Unit tests for the template registry: first publish `wx`, overwrite bumps `rev+1`, idempotent
 * without disk writes, id / label conflicts, and deletion protection.
 */
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, it } from 'node:test'
import assert from 'node:assert/strict'

import { TemplateRegistry } from '../../../src/host/imp/templates/registry.ts'
import type { ImpTemplateDraft } from '../../../src/host/imp/templates/schema.ts'
import { ensureDir } from '../../../src/host/imp/storage/atomic.ts'
import { templatesDir } from '../../../src/host/imp/storage/paths.ts'

let root: string
let registry: TemplateRegistry
let clock = 1_000

function draft(overrides: Partial<ImpTemplateDraft> = {}): ImpTemplateDraft {
  return {
    templateId: 'qq-butler',
    label: 'qq',
    name: { zh: '知识管家', en: 'Knowledge Butler' },
    description: '整理群里的资料并归档',
    plugin: '@acme/dsh-im-qq',
    ...overrides,
  }
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'imp-templates-'))
  ensureDir(templatesDir(root))
  clock = 1_000
  registry = new TemplateRegistry({ root, now: () => clock })
})

afterEach(() => {
  rmSync(root, { recursive: true, force: true })
})

describe('publish', () => {
  it('creates on first publish with rev=1', async () => {
    const result = await registry.publish(draft())
    assert.equal(result.ok, true)
    if (!result.ok) return
    assert.equal(result.created, true)
    assert.equal(result.template.rev, 1)
    assert.equal(result.template.templateId, 'qq-butler')
  })

  it('is idempotent when content is unchanged', async () => {
    const first = await registry.publish(draft())
    assert.equal(first.ok, true)
    clock = 2_000
    const second = await registry.publish(draft())
    assert.equal(second.ok, true)
    if (!second.ok) return
    assert.equal(second.unchanged, true)
    assert.equal(second.template.rev, 1)
    assert.equal(second.template.updatedAt, 1_000)
  })

  it('bumps rev and updatedAt when content changes', async () => {
    await registry.publish(draft())
    clock = 5_000
    const second = await registry.publish(draft({ description: '新描述' }))
    assert.equal(second.ok, true)
    if (!second.ok) return
    assert.equal(second.template.rev, 2)
    assert.equal(second.template.createdAt, 1_000)
    assert.equal(second.template.updatedAt, 5_000)
  })

  it('rejects a template id owned by another plugin', async () => {
    await registry.publish(draft())
    const other = await registry.publish(draft({ plugin: '@other/plugin' }))
    assert.deepEqual(other, { ok: false, error: 'template-id-taken', owner: '@acme/dsh-im-qq' })
  })

  it('rejects a label owned by another template', async () => {
    await registry.publish(draft())
    const other = await registry.publish(draft({ templateId: 'qq-other' }))
    assert.deepEqual(other, { ok: false, error: 'label-taken', owner: '@acme/dsh-im-qq' })
  })

  it('re-validates and returns problems', async () => {
    const result = await registry.publish(draft({ templateId: 'Bad Id' }))
    assert.equal(result.ok, false)
    if (result.ok) return
    assert.equal(result.error, 'invalid')
    if (result.error !== 'invalid') return
    assert.ok(result.problems.some(problem => problem.code === 'invalid-template-id'))
  })
})

describe('list / get', () => {
  it('returns published templates sorted by id', async () => {
    await registry.publish(draft())
    await registry.publish(draft({ templateId: 'qq-a', label: 'qqa' }))
    const list = registry.list()
    assert.deepEqual(list.map(template => template.templateId), ['qq-a', 'qq-butler'])
    assert.equal(registry.get('qq-a')?.label, 'qqa')
    assert.equal(registry.get('nope'), undefined)
  })

  it('skips corrupt files and keeps the rest', async () => {
    await registry.publish(draft())
    writeFileSync(join(templatesDir(root), 'broken.json'), '{ nope', 'utf8')
    const list = registry.list()
    assert.equal(list.length, 1)
    assert.deepEqual(readdirSync(templatesDir(root)).sort(), ['broken.json', 'qq-butler.json'])
  })
})

describe('remove', () => {
  it('refuses while an app uses the template', async () => {
    await registry.publish(draft())
    registry.setUsageResolver(templateId => (templateId === 'qq-butler' ? ['app-1'] : []))
    assert.deepEqual(registry.remove('qq-butler'), {
      ok: false,
      error: 'template-in-use',
      apps: ['app-1'],
    })
  })

  it('removes when unused', async () => {
    await registry.publish(draft())
    assert.deepEqual(registry.remove('qq-butler'), { ok: true, removed: true })
    assert.equal(registry.get('qq-butler'), undefined)
    assert.deepEqual(registry.remove('qq-butler'), { ok: false, error: 'template-not-found' })
  })
})
