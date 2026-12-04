import { describe, it } from 'node:test'
import assert from 'node:assert/strict'

import { ContextRegistry, type ImpContextInput } from '../../../src/host/imp/context/registry.ts'

const input: ImpContextInput = {
  app: { appId: 'app-1', name: '助手', templateId: 'lark-assistant', libraryDir: '/tmp/lib' },
  track: { trackId: 'track-1', label: 'lark' },
  issueId: 'issue-1',
  now: 1_700_000_000_000,
}

describe('ContextRegistry', () => {
  it('rejects an invalid id', () => {
    const registry = new ContextRegistry()
    assert.throws(() => registry.register({ id: 'Bad Id', render: () => [] }), /invalid context id/)
  })

  it('registers, lists and disposes', () => {
    const registry = new ContextRegistry()
    const dispose = registry.register({ id: 'group-chat', render: () => [{ tag: 'note', text: 'hi' }] })
    assert.equal(registry.list().length, 1)
    dispose()
    assert.equal(registry.list().length, 0)
  })

  it('overrides the same id and logs context-overridden', () => {
    const events: string[] = []
    const registry = new ContextRegistry((_level, event) => { events.push(event) })
    registry.register({ id: 'a', render: () => [{ tag: 'note', text: 'first' }] })
    registry.register({ id: 'a', render: () => [{ tag: 'note', text: 'second' }] })
    assert.equal(registry.list().length, 1)
    assert.ok(events.includes('context-overridden'))
  })

  it('renders before/after by order and wraps the label tag', () => {
    const registry = new ContextRegistry()
    registry.register({ id: 'after-b', position: 'after', order: 20, render: () => [{ tag: 'note', text: 'B' }] })
    registry.register({ id: 'after-a', position: 'after', order: 10, render: () => [{ tag: 'note', text: 'A' }] })
    registry.register({ id: 'before-x', position: 'before', render: () => [{ tag: 'note', text: 'X' }] })
    const rendered = registry.renderFor(input, 'lark')
    assert.deepEqual(rendered.before.map(item => item.id), ['before-x'])
    assert.deepEqual(rendered.after.map(item => item.id), ['after-a', 'after-b'])
    assert.ok(rendered.after[0]?.text.startsWith('<imp_lark_context_after_a>'))
  })

  it('skips render failures and empty results', () => {
    const events: string[] = []
    const registry = new ContextRegistry((_level, event) => { events.push(event) })
    registry.register({ id: 'boom', render: () => { throw new Error('nope') } })
    registry.register({ id: 'empty', render: () => undefined })
    const rendered = registry.renderFor(input, 'lark')
    assert.equal(rendered.after.length, 0)
    assert.ok(events.includes('context-render-failed'))
  })

  it('filters by template id', () => {
    const registry = new ContextRegistry()
    registry.register({ id: 'only-other', templates: ['wecom-assistant'], render: () => [{ tag: 'note', text: 'x' }] })
    assert.equal(registry.renderFor(input, 'lark').after.length, 0)
  })

  it('truncates oversized output and marks truncated', () => {
    const registry = new ContextRegistry()
    registry.register({
      id: 'huge',
      render: () => Array.from({ length: 20 }, (_, index) => ({ tag: 'note', text: `line-${String(index)}-${'x'.repeat(200)}` })),
    })
    const text = registry.renderFor(input, 'lark').after[0]?.text ?? ''
    assert.ok(text.includes('truncated="true"'))
    assert.ok(text.length < 3000)
  })

  it('marks truncated when the budget cut a node, and when a node text was clipped', () => {
    const budget = new ContextRegistry()
    budget.register({
      id: 'budget',
      // 每个节点都会被截到 200 字；6 个加起来就超过 800 字的总额。
      render: () => Array.from({ length: 6 }, () => ({ tag: 'note', text: 'x'.repeat(500) })),
    })
    const cut = budget.renderFor(input, 'lark').after[0]?.text ?? ''
    assert.ok(cut.includes('truncated="true"'))
    assert.ok((cut.match(/<note>/g) ?? []).length < 6)

    const long = new ContextRegistry()
    long.register({ id: 'long', render: () => [{ tag: 'note', text: 'c'.repeat(500) }] })
    assert.ok((long.renderFor(input, 'lark').after[0]?.text ?? '').includes('truncated="true"'))
  })
})
