/**
 * Custom channel registry unit tests: reserved/conflicting ids, required targets, template size,
 * summary and extension block rendering, tool rows.
 */
import { describe, it } from 'node:test'
import assert from 'node:assert/strict'

import { ChannelRegistry, type ImpDistillChannel } from '../../../src/host/imp/channels/registry.ts'

function channel(overrides: Partial<ImpDistillChannel> = {}): ImpDistillChannel {
  return {
    id: 'docs',
    labels: ['qq'],
    label: { zh: '文档', en: 'Docs' },
    targets: ['docs'],
    guidance: 'Write docs/ style pages.',
    ...overrides,
  }
}

describe('registerChannel', () => {
  it('registers and disposes', () => {
    const registry = new ChannelRegistry()
    const result = registry.registerChannel(channel())
    assert.equal(result.ok, true)
    assert.equal(registry.size, 1)
    if (result.ok) result.dispose()
    assert.equal(registry.size, 0)
  })

  it('rejects reserved ids, duplicates and empty targets', () => {
    const registry = new ChannelRegistry()
    assert.equal(registry.registerChannel(channel({ id: 'memory' })).ok, false)
    assert.equal(registry.registerChannel(channel({ targets: [] })).ok, false)
    assert.equal(registry.registerChannel(channel({ id: 'Bad Id' })).ok, false)
    assert.equal(registry.registerChannel(channel()).ok, true)
    const duplicate = registry.registerChannel(channel())
    assert.equal(duplicate.ok, false)
    if (!duplicate.ok) assert.equal(duplicate.error, 'channel-id-taken')
  })

  it('rejects oversized or unsafe templates', () => {
    const registry = new ChannelRegistry()
    assert.equal(registry.registerChannel(channel({ templates: { '../x.md': 'x' } })).ok, false)
    assert.equal(registry.registerChannel(channel({ templates: { 'big.md': 'x'.repeat(33 * 1024) } })).ok, false)
    assert.equal(registry.registerChannel(channel({ templates: { 'ok.md': '# ok' } })).ok, true)
  })

  it('only applies to its labels', () => {
    const registry = new ChannelRegistry()
    registry.registerChannel(channel({ id: 'docs', labels: ['qq'] }))
    registry.registerChannel(channel({ id: 'tickets', labels: ['wecom'] }))
    assert.deepEqual(registry.channelsFor('qq').map(item => item.id), ['docs'])
    assert.deepEqual(registry.channelsFor('wecom').map(item => item.id), ['tickets'])
    assert.equal(registry.allows('docs', 'qq'), true)
    assert.equal(registry.allows('docs', 'wecom'), false)
    assert.equal(registry.allows('memory', 'anything'), true)
  })

  it('builds persona summaries and protocol/context extras', () => {
    const registry = new ChannelRegistry()
    registry.registerChannel(channel({
      summary: { hint: 'look here', entries: [{ name: 'a', description: 'b' }] },
      renderProtocol: () => [{ tag: 'docs_rules', lines: ['x'] }],
      renderContext: () => [{ tag: 'scope', text: 'y' }],
      toolHint: 'doc conventions',
    }))
    const ctx = { appId: 'a1', appName: 'A', label: 'qq', libraryDir: '/lib' }
    const channelCtx = { app: { appId: 'a1', name: 'A', libraryDir: '/lib' } }
    assert.deepEqual(registry.summariesFor(ctx).map(item => item.name), ['docs'])
    assert.deepEqual(registry.protocolExtras('qq', channelCtx).map(node => node.tag), ['docs_rules'])
    assert.deepEqual(registry.contextExtras('docs', channelCtx).map(node => node.tag), ['scope'])
    assert.deepEqual(registry.toolLines(), ['- docs (文档): doc conventions'])
  })

  it('survives a throwing renderer', () => {
    const registry = new ChannelRegistry()
    registry.registerChannel(channel({
      renderProtocol: () => {
        throw new Error('boom')
      },
    }))
    assert.deepEqual(registry.protocolExtras('qq', { app: { appId: 'a1', name: 'A', libraryDir: '/lib' } }), [])
  })

  it('registers persona blocks with order and rejects duplicates', () => {
    const registry = new ChannelRegistry()
    const ctx = { appId: 'a1', appName: 'A', label: 'qq', libraryDir: '/lib' }
    const first = registry.registerPersonaBlock({
      id: 'api-rules',
      labels: ['qq'],
      order: 10,
      render: () => ({ tag: 'rules', hint: 'h', lines: ['one'] }),
    })
    assert.equal(first.ok, true)
    const second = registry.registerPersonaBlock({
      id: 'api-rules',
      labels: ['qq'],
      render: () => ({ tag: 'rules', lines: ['two'] }),
    })
    assert.equal(second.ok, false)
    assert.deepEqual(registry.blocksFor(ctx), [{ tag: 'rules', attrs: undefined, hint: 'h', lines: ['one'] }])
  })

  it('exposes curator channels as defaults + custom', () => {
    const registry = new ChannelRegistry()
    registry.registerChannel(channel({ targets: ['docs', 'docs/index.md'] }))
    const ids = registry.curatorChannels().map(item => item.id)
    assert.deepEqual(ids, ['persona', 'skill', 'memory', 'docs'])
    assert.deepEqual(registry.curatorChannels().find(item => item.id === 'docs')?.writes, ['docs', 'docs/index.md'])
  })

  it('rejects template files whose derived tags collide', () => {
    const registry = new ChannelRegistry()
    // `index.md` and `index.markdown` derive the same element name, making two files fight over one tag.
    const result = registry.registerChannel(channel({
      templates: { 'index.md': '# a', 'index.markdown': '# b' },
    }))
    assert.equal(result.ok, false)
    if (!result.ok) assert.equal(result.error, 'invalid-channel-templates')
  })

  it('passes renderContext through to the curator with the app shape', () => {
    const registry = new ChannelRegistry()
    const seen: unknown[] = []
    registry.registerChannel(channel({
      renderContext: input => {
        seen.push(input)
        return [{ tag: 'scope', text: 'y' }]
      },
    }))
    const curator = registry.curatorChannels().find(item => item.id === 'docs')
    // The distillation side gets { appId, appName, cwd }, while the channel side sees { app: { appId, name, libraryDir } }.
    const nodes = curator?.renderContext?.({ appId: 'a1', appName: 'A', cwd: '/lib' })
    assert.deepEqual(nodes?.map(node => node.tag), ['scope'])
    assert.deepEqual(seen, [{ app: { appId: 'a1', name: 'A', libraryDir: '/lib' } }])
  })
})
