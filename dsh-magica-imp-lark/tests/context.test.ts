import { describe, it } from 'node:test'
import assert from 'node:assert/strict'

import { buildDmContext, buildGroupContext, buildLarkContext } from '../src/imp/context.ts'

const dm = { chatId: 'oc_dm', chatType: 'p2p' as const, label: 'lark', userId: 'ou_u', userName: 'snow' }
const group = { chatId: 'oc_g', chatType: 'group' as const, label: 'lark', userName: 'snow' }

describe('lark contexts', () => {
  it('renders a dm context with user identity', () => {
    const nodes = buildDmContext(dm)
    assert.equal(nodes[0]?.tag, 'lark_dm')
    assert.equal(nodes[0]?.attrs?.user, 'snow')
    assert.ok(nodes[0]?.lines?.some(line => line.includes('单聊')))
    assert.ok(nodes[0]?.lines?.some(line => line.includes('私密')))
  })

  it('renders a group context with chat name and mention rule', () => {
    const nodes = buildGroupContext(group)
    assert.equal(nodes[0]?.tag, 'lark_group')
    assert.equal(nodes[0]?.attrs?.name, 'lark')
    assert.ok(nodes[0]?.lines?.some(line => line.includes('@')))
  })

  it('chooses by chat type', () => {
    assert.equal(buildLarkContext(dm)[0]?.tag, 'lark_dm')
    assert.equal(buildLarkContext(group)[0]?.tag, 'lark_group')
  })
})
