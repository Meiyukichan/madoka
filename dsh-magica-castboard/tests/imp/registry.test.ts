/**
 * Unit tests for the assistant registry: creation transaction, idempotency, unique names,
 * missing template, rename, and deletion keeping the library.
 */
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, it } from 'node:test'
import assert from 'node:assert/strict'

import { AppRegistry } from '../../src/host/imp/apps/registry.ts'
import { syncScaffold } from '../../src/host/imp/scaffold.ts'
import { TemplateRegistry } from '../../src/host/imp/templates/registry.ts'
import { ensureDir } from '../../src/host/imp/storage/atomic.ts'
import { appDir, partnerRoot, scaffoldDir, templatesDir } from '../../src/host/imp/storage/paths.ts'

const PKG_SCAFFOLD = join(import.meta.dirname, '..', '..', 'resources', 'assistant-scaffold')

let root: string
let templates: TemplateRegistry
let apps: AppRegistry
let clock = 1_000

function makeApp(overrides: Record<string, unknown> = {}) {
  return {
    name: '知识管家',
    templateId: 'qq-butler',
    account: { bot: 'bot-1', owner: 'r1' },
    ...overrides,
  }
}

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), 'imp-apps-'))
  ensureDir(templatesDir(root))
  ensureDir(scaffoldDir(root))
  syncScaffold(PKG_SCAFFOLD, root, scaffoldDir(root))
  clock = 1_000
  templates = new TemplateRegistry({ root, now: () => clock })
  apps = new AppRegistry({ root, templates, now: () => clock })
  await templates.publish({
    templateId: 'qq-butler',
    label: 'qq',
    name: { zh: '知识管家' },
    description: '整理资料',
    plugin: '@acme/dsh-im-qq',
    persona: 'You are Knowledge Butler.',
  })
})

afterEach(() => {
  rmSync(root, { recursive: true, force: true })
})

describe('create', () => {
  it('builds the library from scaffold and records the app', async () => {
    const result = await apps.create(makeApp())
    assert.equal(result.ok, true)
    if (!result.ok || !result.created) return

    const dir = appDir(root, result.app.appId)
    assert.equal(result.app.libraryDir, dir)
    assert.deepEqual(result.report.copied.includes('index.md'), true)
    assert.equal(readFileSync(join(dir, 'persona', 'person.md'), 'utf8').trim(), 'You are Knowledge Butler.')
    assert.equal(readFileSync(join(dir, 'skills.json'), 'utf8').trim(), '[]')
    // `_template.md` is not copied
    assert.equal(existsSync(join(dir, 'memory', 'topics', '_template.md')), false)
    assert.equal(apps.byName('知识管家')?.appId, result.app.appId)
    // Temp dir cleaned up when done: no `.staging` left after a successful creation.
    assert.equal(existsSync(join(partnerRoot(root), '.staging')), false)
  })

  it('adopts an existing library instead of overwriting it', async () => {
    // Directory already occupied (an external migration landed the library first): fill gaps
    // in place, do not overwrite, and do not count it as "newly created" — if the later ledger
    // write fails, someone else's library must not be deleted.
    const appId = 'app-occupied'
    const dir = appDir(root, appId)
    ensureDir(dir)
    ensureDir(join(dir, 'persona'))
    writeFileSync(join(dir, 'persona', 'person.md'), '既有的人格\n', 'utf8')
    const result = await apps.create(makeApp({ appId }))
    assert.equal(result.ok, true)
    if (!result.ok) return
    assert.equal(result.created, true)
    // Existing content must not change by a single byte.
    assert.equal(readFileSync(join(dir, 'persona', 'person.md'), 'utf8'), '既有的人格\n')
    // Scaffold completed: the files from scaffold should now exist.
    assert.equal(existsSync(join(dir, 'skills.json')), true)
    assert.equal(existsSync(join(partnerRoot(root), '.staging')), false)
  })

  it('is idempotent by name (case-insensitive)', async () => {
    const first = await apps.create(makeApp({ name: 'Butler' }))
    assert.equal(first.ok && first.created, true)
    const second = await apps.create(makeApp({ name: 'butler' }))
    assert.equal(second.ok, true)
    if (!second.ok) return
    assert.equal(second.created, false)
  })

  it('rejects an unknown template', async () => {
    const result = await apps.create(makeApp({ templateId: 'nope' }))
    assert.deepEqual(result, { ok: false, error: 'template-not-found' })
  })

  it('rejects invalid names', async () => {
    const result = await apps.create(makeApp({ name: 'a/b' }))
    assert.deepEqual(result, { ok: false, error: 'invalid-name' })
  })

  it('uses the template name as the default label', async () => {
    const result = await apps.create(makeApp())
    assert.equal(result.ok, true)
    if (!result.ok) return
    assert.equal(result.app.label, '知识管家')
    assert.equal(result.app.plugin, '@acme/dsh-im-qq')
  })
})

describe('rename / retemplate / remove', () => {
  it('renames without touching the directory', async () => {
    const created = await apps.create(makeApp())
    assert.equal(created.ok, true)
    if (!created.ok) return
    const dir = created.app.libraryDir

    const renamed = await apps.rename(created.app.appId, '新名字')
    assert.equal(renamed.ok, true)
    assert.equal(apps.get(created.app.appId)?.name, '新名字')
    assert.equal(apps.get(created.app.appId)?.libraryDir, dir)
  })

  it('refuses a rename to an existing name', async () => {
    await apps.create(makeApp({ name: 'A' }))
    const second = await apps.create(makeApp({ name: 'B' }))
    assert.equal(second.ok, true)
    if (!second.ok) return
    const result = await apps.rename(second.app.appId, 'a')
    assert.deepEqual(result, { ok: false, error: 'name-taken' })
  })

  it('reads and updates the human-owned profile files', async () => {
    const created = await apps.create(makeApp({ persona: '旧的设定' }))
    assert.equal(created.ok, true)
    if (!created.ok) return
    const { appId, libraryDir } = created.app

    assert.deepEqual(apps.readProfile(appId), { appId, name: '知识管家', persona: '旧的设定', skills: [] })

    const updated = await apps.updateProfile(appId, {
      name: '新设定助手',
      persona: '你是严谨的后端工程师。',
      skills: [{ name: 'playwright', description: '打开网页看渲染' }],
    })
    assert.equal(updated.ok, true)
    if (!updated.ok) return
    assert.equal(updated.profile?.name, '新设定助手')
    assert.equal(updated.profile?.persona, '你是严谨的后端工程师。')
    assert.deepEqual(updated.profile?.skills, [{ name: 'playwright', description: '打开网页看渲染' }])
    assert.equal(readFileSync(join(libraryDir, 'persona', 'person.md'), 'utf8'), '你是严谨的后端工程师。\n')

    // Clearing persona means deleting the file (falls back to the template persona).
    await apps.updateProfile(appId, { persona: '   ' })
    assert.equal(existsSync(join(libraryDir, 'persona', 'person.md')), false)
  })

  it('rejects unknown apps, duplicate names and too many skills', async () => {
    assert.deepEqual(await apps.updateProfile('nope', { persona: 'x' }), { ok: false, error: 'app-not-found' })

    const first = await apps.create(makeApp({ name: 'A' }))
    const second = await apps.create(makeApp({ name: 'B' }))
    assert.equal(first.ok && second.ok, true)
    if (!first.ok || !second.ok) return

    assert.deepEqual(await apps.updateProfile(second.app.appId, { name: 'a' }), { ok: false, error: 'name-taken' })
    const many = Array.from({ length: 16 }, (_, index) => ({ name: `s${String(index)}`, description: '' }))
    assert.deepEqual(await apps.updateProfile(first.app.appId, { skills: many }), { ok: false, error: 'skills-too-many' })
  })

  it('removes the record and the library by default', async () => {
    const created = await apps.create(makeApp())
    assert.equal(created.ok, true)
    if (!created.ok) return
    const dir = created.app.libraryDir
    assert.equal((await apps.remove(created.app.appId)).ok, true)
    assert.equal(existsSync(dir), false)
    assert.equal(apps.get(created.app.appId), undefined)
  })

  it('keeps the library with keepLibrary', async () => {
    const created = await apps.create(makeApp())
    assert.equal(created.ok, true)
    if (!created.ok) return
    const dir = created.app.libraryDir
    await apps.remove(created.app.appId, { keepLibrary: true })
    assert.equal(existsSync(dir), true)
  })

  it('reports apps that use a template (delete guard)', async () => {
    const created = await apps.create(makeApp())
    assert.equal(created.ok, true)
    const removed = templates.remove('qq-butler')
    assert.equal(removed.ok, false)
    if (removed.ok) return
    assert.equal(removed.error, 'template-in-use')
    assert.deepEqual(removed.apps, created.ok ? [created.app.appId] : [])
  })

  it('upgrades an owner recorded with a per-app open_id to a union_id', async () => {
    // An open_id owner can never match a group message under the same key, so the
    // upgrade to union_id must be allowed even though a "real" owner is already bound.
    const created = await apps.create(makeApp({ account: { bot: 'bot-1', owner: 'Alice (ou_example)' } }))
    assert.equal(created.ok, true)
    if (!created.ok) return
    await apps.setOwner(created.app.appId, 'Alice (on_example)')
    assert.equal(apps.get(created.app.appId)?.account.owner, 'Alice (on_example)')
  })

  it('does not replace a union_id owner with another id', async () => {
    const created = await apps.create(makeApp({ account: { bot: 'bot-1', owner: 'Alice (on_example)' } }))
    assert.equal(created.ok, true)
    if (!created.ok) return
    await apps.setOwner(created.app.appId, 'Someone else (on_0000000)')
    assert.equal(apps.get(created.app.appId)?.account.owner, 'Alice (on_example)')
  })

  it('replaces the bare bridge account with the real owner once', async () => {
    const created = await apps.create(makeApp())
    assert.equal(created.ok, true)
    if (!created.ok) return
    await apps.setOwner(created.app.appId, 'Alice (on_example)', { overwrite: true })
    assert.equal(apps.get(created.app.appId)?.account.owner, 'Alice (on_example)')
  })
})
