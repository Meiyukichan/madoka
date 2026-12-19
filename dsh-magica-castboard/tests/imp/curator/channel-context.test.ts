/**
 * Two downstream spots for custom channels: `<templates>` and the extension nodes after `</templates>`.
 *
 * Key constraints:
 * - The `<templates>` shape of the three built-in channels stays **byte-for-byte unchanged**
 *   (`<index>` / `<new_topic>` …);
 * - Custom channels derive an element name of the same shape from the filename
 *   (`index.md` → `<index>`, `item/_template.md` → `<new_item>`);
 * - `renderContext`'s nodes are inserted between `</templates>` and `<channel_guidance>`.
 */
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, it } from 'node:test'
import assert from 'node:assert/strict'

import { buildCuratorContext, templateTagOf } from '../../../src/host/imp/curator/context.ts'
import type { CuratorTarget } from '../../../src/host/imp/curator/service.ts'
import { listChannelFiles, syncScaffold, writeChannelTemplates } from '../../../src/host/imp/scaffold.ts'

let root: string
let scaffoldRoot: string

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'imp-channel-context-'))
  scaffoldRoot = join(root, 'scaffold')
})

afterEach(() => {
  rmSync(root, { recursive: true, force: true })
})

function target(overrides: Partial<CuratorTarget> = {}): CuratorTarget {
  return {
    appId: 'a1',
    appName: 'Butler',
    channel: 'docs',
    cwd: join(root, 'partner', 'a1'),
    batchFile: join(root, 'queue', 'docs.batch-1.jsonl'),
    writes: ['docs', 'docs/index.md'],
    pending: 2,
    guidance: 'Write docs/ pages.',
    ...overrides,
  }
}

describe('templateTagOf', () => {
  it('derives the same element names as the built-in channels', () => {
    assert.equal(templateTagOf('index.md'), 'index')
    assert.equal(templateTagOf('skills.json'), 'skills')
    assert.equal(templateTagOf('character.md'), 'character')
    assert.equal(templateTagOf('topics/_template.md'), 'new_topic')
    assert.equal(templateTagOf('relationships/_template.md'), 'new_relationship')
    assert.equal(templateTagOf('item/_template.md'), 'new_item')
  })

  it('handles edge cases the registry then validates', () => {
    // No extension: use the base name directly.
    assert.equal(templateTagOf('README'), 'readme')
    // Top-level `_template.md` has no parent directory to singularize — it derives an invalid
    // tag, and registration rejects it.
    assert.equal(TAG_HOLDS(templateTagOf('_template.md')), false)
    // A Chinese filename derives an empty tag, likewise blocked by registration validation.
    assert.equal(TAG_HOLDS(templateTagOf('文档.md')), false)
  })
})

/** Same as registry's `TAG`: `^[a-z][a-z0-9_]*$`. */
function TAG_HOLDS(tag: string): boolean {
  return /^[a-z][a-z0-9_]*$/.test(tag)
}

describe('channel templates on disk', () => {
  it('writes templates under scaffold/<id>/ and lists them back', () => {
    const synced = writeChannelTemplates(scaffoldRoot, 'docs', {
      'index.md': '# Docs\n',
      'item/_template.md': '# item\n',
    })
    assert.equal(synced.written, 2)
    assert.deepEqual(listChannelFiles(scaffoldRoot, 'docs'), ['index.md', 'item/_template.md'])

    // Identical content → write no files (registration may run repeatedly).
    const again = writeChannelTemplates(scaffoldRoot, 'docs', {
      'index.md': '# Docs\n',
      'item/_template.md': '# item\n',
    })
    assert.equal(again.written, 0)
    assert.equal(again.skipped, 2)
  })
})

describe('buildCuratorContext', () => {
  it('keeps the built-in template shape untouched', () => {
    const xml = buildCuratorContext(target({ channel: 'memory', writes: ['memory', 'index.md'] }), scaffoldRoot)
    assert.match(xml, /<index>.*scaffold[\\/]index\.md<\/index>/)
    assert.match(xml, /<new_topic>.*memory[\\/]topics[\\/]_template\.md<\/new_topic>/)
    assert.match(xml, /<channel_guidance>Write docs\/ pages\.<\/channel_guidance>/)
  })

  it('renders a custom channel as <index> + <new_item>, like the built-ins', () => {
    writeChannelTemplates(scaffoldRoot, 'docs', {
      'index.md': '# Docs\n',
      'item/_template.md': '# item\n',
    })
    const xml = buildCuratorContext(target(), scaffoldRoot)
    assert.match(xml, /<channel>docs<\/channel>/)
    assert.match(xml, /<index>.*docs[\\/]index\.md<\/index>/)
    assert.match(xml, /<new_item>.*docs[\\/]item[\\/]_template\.md<\/new_item>/)
  })

  it('places renderContext nodes between </templates> and <channel_guidance>', () => {
    writeChannelTemplates(scaffoldRoot, 'docs', { 'index.md': '# Docs\n' })
    const xml = buildCuratorContext(target(), scaffoldRoot, [{ tag: 'scope', text: 'api only' }])
    const templatesEnd = xml.indexOf('</templates>')
    const scopeAt = xml.indexOf('<scope>api only</scope>')
    const guidanceAt = xml.indexOf('<channel_guidance>')
    assert.ok(templatesEnd >= 0 && scopeAt > templatesEnd, 'scope must follow </templates>')
    assert.ok(guidanceAt > scopeAt, 'scope must precede <channel_guidance>')
  })

  it('leaves the block out entirely when there are no extra nodes', () => {
    writeChannelTemplates(scaffoldRoot, 'docs', { 'index.md': '# Docs\n' })
    const xml = buildCuratorContext(target(), scaffoldRoot)
    assert.ok(!xml.includes('<scope>'))
  })
})

describe('syncScaffold still owns the built-in skeleton', () => {
  it('writes the packaged skeleton without touching channel directories', () => {
    const pkg = join(root, 'pkg')
    mkdirSync(pkg, { recursive: true })
    writeFileSync(join(pkg, 'index.md'), '# root\n')
    writeFileSync(join(pkg, '.version'), '1\n')
    writeChannelTemplates(scaffoldRoot, 'docs', { 'index.md': '# Docs\n' })

    syncScaffold(pkg, root, scaffoldRoot)

    // The built-in scaffold lands at the scaffold root; channel directories are kept as-is.
    assert.equal(existsSync(join(scaffoldRoot, 'index.md')), true)
    assert.deepEqual(listChannelFiles(scaffoldRoot, 'docs'), ['index.md'])
  })
})
