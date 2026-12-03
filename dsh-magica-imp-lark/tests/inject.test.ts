import { describe, it } from 'node:test'
import assert from 'node:assert/strict'

import { buildDmContext } from '../src/imp/context.ts'
import { ContextInjector, buildContextMessage, larkContextSection, renderNodes } from '../src/imp/inject.ts'

describe('context message', () => {
  it('names the section like imp does', () => {
    assert.equal(larkContextSection('dm'), 'imp-lark-context-dm')
    assert.equal(larkContextSection('group', 'lark'), 'imp-lark-context-group')
  })

  it('builds a host-compatible snapshot message', () => {
    const nodes = buildDmContext({ chatId: 'oc_1', chatType: 'p2p', label: 'lark', userName: 'snow' })
    const message = buildContextMessage({ sectionId: 'dm', nodes })
    assert.equal(message.source.kind, 'imp-lark-context-dm')
    assert.equal(message.source.form, 'snapshot')
    assert.equal(message.source.sections[0]?.name, 'imp-lark-context-dm')
    assert.ok(message.source.sections[0]?.text.includes('<lark_dm'))
    assert.equal(message.role, 'user')
  })

  it('renders text nodes', () => {
    assert.equal(renderNodes([{ tag: 'x', attrs: { a: 'b' }, text: 'hi' }]), '<x a="b">hi</x>')
  })
})

describe('ContextInjector', () => {
  const chat = { chatId: 'oc_1', chatType: 'p2p' as const, label: 'lark', userName: 'snow' }

  it('injects once per session and section', async () => {
    const injected: unknown[] = []
    const injector = new ContextInjector({
      agents: { get: () => ({ inject: message => { injected.push(message) } }) },
      resolveSession: async () => ({ sessionId: 's-1' }),
      chatOfTrack: () => chat,
    })
    assert.equal(await injector.injectForTrack('track-1'), true)
    assert.equal(await injector.injectForTrack('track-1'), false)
    assert.equal(injected.length, 1)
    injector.clear('s-1')
    assert.equal(await injector.injectForTrack('track-1'), true)
  })

  it('skips when chat or session is unknown', async () => {
    const injector = new ContextInjector({
      agents: { get: () => undefined },
      resolveSession: async () => undefined,
      chatOfTrack: () => undefined,
    })
    assert.equal(await injector.injectForTrack('x'), false)
  })
})
