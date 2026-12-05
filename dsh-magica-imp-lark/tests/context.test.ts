import { describe, it } from 'node:test'
import assert from 'node:assert/strict'

import {
  buildDmContext,
  buildGroupContext,
  buildLarkContext,
  larkContextSection,
  registerLarkContexts,
} from '../src/imp/context.ts'
import type { LarkContextChat } from '../src/imp/context.ts'

const dm: LarkContextChat = { chatId: 'oc_dm', chatType: 'p2p', label: 'lark', userId: 'ou_u', userName: 'snow' }
const group: LarkContextChat = { chatId: 'oc_g', chatType: 'group', label: 'lark', userName: 'snow' }

interface Registered {
  id: string
  position?: 'before' | 'after'
  name?: string
  templates?: readonly string[]
  render: (input: {
    app: { appId: string }
    track: { trackId: string }
    issueId: string
    now: number
  }) => readonly { tag: string }[] | undefined
}

function fakeRegistry(): { face: { register: (item: Registered) => () => void }; items: Map<string, Registered> } {
  const items = new Map<string, Registered>()
  return {
    items,
    face: {
      register(item) {
        items.set(item.id, item)
        return () => { items.delete(item.id) }
      },
    },
  }
}

const inputFor = (trackId: string) => ({ app: { appId: 'app-1' }, track: { trackId }, issueId: 'issue-1', now: 0 })

/** Minimal XML rendering, matching what imp does, so the length check measures the real thing. */
interface XmlNode {
  tag: string
  attrs?: Record<string, string | undefined>
  text?: string
  children?: readonly XmlNode[]
}

function renderXml(node: XmlNode): string {
  const attrs = Object.entries(node.attrs ?? {})
    .filter((entry): entry is [string, string] => typeof entry[1] === 'string')
    .map(([key, value]) => ` ${key}="${value}"`)
    .join('')
  const children = node.children ?? []
  const inner = children.length > 0
    ? children.map(renderXml).join('')
    : (node.text ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
  return `<${node.tag}${attrs}>${inner}</${node.tag}>`
}

describe('lark contexts', () => {
  it('renders a dm context with user identity', () => {
    const nodes = buildDmContext(dm)
    assert.equal(nodes[0]?.tag, 'lark_direct_message')
    // user= 带完整「id name」；正文那句只写名字。
    assert.equal(nodes[0]?.attrs?.user, 'ou_u snow')
    assert.equal(nodes[0]?.text, 'You are in a direct message with snow.')
  })

  it('renders a group context as WeLink-style sub-tags', () => {
    const nodes = buildGroupContext(group)
    assert.equal(nodes[0]?.tag, 'lark_group')
    assert.equal(nodes[0]?.attrs?.name, 'lark')
    const tags = (nodes[0]?.children ?? []).map(child => child.tag)
    assert.deepEqual(tags, ['context', 'frequency', 'addressed', 'not_addressed', 'urgent', 'noise', 'peers'])
    const addressed = nodes[0]?.children?.find(child => child.tag === 'addressed')
    assert.ok(addressed?.text?.includes('@-mention'))
    const noise = nodes[0]?.children?.find(child => child.tag === 'noise')
    assert.ok(noise?.text?.includes('chatter as tasks'))
    const peers = nodes[0]?.children?.find(child => child.tag === 'peers')
    assert.ok(peers?.text?.includes('main issue id'))
    assert.ok(peers?.text?.includes('role=assigner'))
    const frequency = nodes[0]?.children?.find(child => child.tag === 'frequency')
    assert.ok(frequency?.attrs?.hint?.includes('fast'))
    // chat_id 只在属性上出现一次，正文不重复。
    const rendered = JSON.stringify(nodes)
    assert.equal(rendered.split(String(nodes[0]?.attrs?.chat_id)).length - 1, 1)
  })

  it('keeps the group context under imp\'s per-node budget', () => {
    // imp drops a node that exceeds its budget, silently — no log, no partial node — so every
    // group chat would simply never receive this block. The budget is 800 rendered chars.
    // This is a real regression: adding the `peers` line once pushed it over.
    const nodes = buildGroupContext({
      ...group,
      chatId: 'oc_0b86584439781dc537bbbc9be33a728a',
      label: '神秘中转站',
    })
    const rendered = nodes.map(node => renderXml(node as unknown as XmlNode)).join('\n')
    assert.ok(rendered.length < 800, `rendered ${String(rendered.length)} chars, budget is 800`)
  })

  it('chooses by chat type', () => {    assert.equal(buildLarkContext(dm)[0]?.tag, 'lark_direct_message')
    assert.equal(buildLarkContext(group)[0]?.tag, 'lark_group')
  })

  it('names sections the way imp does', () => {
    assert.equal(larkContextSection('dm'), 'imp-lark-context-dm')
    assert.equal(larkContextSection('group', 'lark'), 'imp-lark-context-group')
  })
})

describe('registerLarkContexts', () => {
  it('registers dm and group as after contexts and disposes both', () => {
    const registry = fakeRegistry()
    const dispose = registerLarkContexts({ contexts: registry.face, chatOfTrack: () => dm })
    assert.deepEqual([...registry.items.keys()].sort(), ['dm', 'group'])
    assert.equal(registry.items.get('dm')?.position, 'after')
    assert.equal(registry.items.get('dm')?.name, 'imp-lark-context-dm')
    assert.equal(registry.items.get('group')?.name, 'imp-lark-context-group')
    dispose()
    assert.equal(registry.items.size, 0)
  })

  it('renders only the matching chat type', () => {
    const registry = fakeRegistry()
    registerLarkContexts({ contexts: registry.face, chatOfTrack: trackId => (trackId === 'p2p-track' ? dm : group) })
    assert.equal(registry.items.get('dm')?.render(inputFor('p2p-track'))?.[0]?.tag, 'lark_direct_message')
    assert.equal(registry.items.get('dm')?.render(inputFor('group-track')), undefined)
    assert.equal(registry.items.get('group')?.render(inputFor('group-track'))?.[0]?.tag, 'lark_group')
    assert.equal(registry.items.get('group')?.render(inputFor('p2p-track')), undefined)
  })

  it('skips rendering when the chat is unknown and passes templates through', () => {
    const registry = fakeRegistry()
    registerLarkContexts({ contexts: registry.face, chatOfTrack: () => undefined, templates: ['lark-assistant'] })
    assert.equal(registry.items.get('dm')?.render(inputFor('x')), undefined)
    assert.deepEqual(registry.items.get('dm')?.templates, ['lark-assistant'])
  })
})
