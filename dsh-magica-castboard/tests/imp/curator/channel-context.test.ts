/**
 * 自定义通道的两处下游：`<templates>` 与 `</templates>` 之后的扩展节点。
 *
 * 关键约束：
 * - 内置三通道的 `<templates>` 形状**一字不变**（`<index>` / `<new_topic>` …）；
 * - 自定义通道按文件名推导同形的元素名（`index.md` → `<index>`，`item/_template.md` → `<new_item>`）；
 * - `renderContext` 的节点插在 `</templates>` 与 `<channel_guidance>` 之间。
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
    // 没有扩展名：基名直接用。
    assert.equal(templateTagOf('README'), 'readme')
    // 顶层的 `_template.md` 没有父目录可单数化 —— 推导出非法标签，注册会被拒。
    assert.equal(TAG_HOLDS(templateTagOf('_template.md')), false)
    // 中文文件名推导出空标签，同样由注册校验拦下。
    assert.equal(TAG_HOLDS(templateTagOf('文档.md')), false)
  })
})

/** 与 registry 的 `TAG` 一致：`^[a-z][a-z0-9_]*$`。 */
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

    // 内容相同 → 一个文件都不写（注册可能重复执行）。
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

    // 内置骨架落在 scaffold 根，通道目录原样保留。
    assert.equal(existsSync(join(scaffoldRoot, 'index.md')), true)
    assert.deepEqual(listChannelFiles(scaffoldRoot, 'docs'), ['index.md'])
  })
})
