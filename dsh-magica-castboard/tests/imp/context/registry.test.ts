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

  it('injects oversized output in full and only logs a warning', () => {
    const events: string[] = []
    const registry = new ContextRegistry((_level, event) => { events.push(event) })
    registry.register({
      id: 'huge',
      render: () => Array.from({ length: 20 }, (_, index) => ({ tag: 'note', text: `line-${String(index)}-${'x'.repeat(200)}` })),
    })
    const text = registry.renderFor(input, 'lark').after[0]?.text ?? ''
    // 20 个节点一个不少，也没有 truncated 标记：注入什么由注册方决定。
    assert.equal((text.match(/<note>/g) ?? []).length, 20)
    assert.ok(!text.includes('truncated'))
    // 但要留下痕迹，避免「怎么少了一段」这类问题无从查起。
    assert.ok(events.includes('context-long'))
  })

  it('never drops a context for being long', () => {
    // 字数不再影响是否注入：群聊上下文约 889 字，旧预算 800 把它整条丢掉，
    // 群会话于是静默少了一段。长一点也要给，少一段会让模型按错误前提作答。
    const long = new ContextRegistry()
    long.register({
      id: 'long',
      render: () => Array.from({ length: 6 }, () => ({ tag: 'note', text: 'x'.repeat(500) })),
    })
    const text = long.renderFor(input, 'lark').after[0]?.text ?? ''
    // 6 个节点全在，单节点文本也不截：注入什么由注册方决定。
    assert.equal((text.match(/<note>/g) ?? []).length, 6)
    assert.ok(!text.includes('truncated'))

    // 节点多也不再截（旧实现超过 8 个就丢剩下的，同样无日志）。
    const many = new ContextRegistry()
    many.register({
      id: 'many',
      render: () => Array.from({ length: 12 }, () => ({ tag: 'note', text: 'y' })),
    })
    const full = many.renderFor(input, 'lark').after[0]?.text ?? ''
    assert.equal((full.match(/<note>/g) ?? []).length, 12)
  })
})
