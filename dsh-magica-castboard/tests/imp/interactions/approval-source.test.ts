/**
 * Escalation approvals from assistant sessions are always denied; non-assistant sessions pass
 * through unchanged.
 *
 * Approvals have no pending projection and can only rely on the answerer; once claimed, DSH
 * natively recovered sessions do not hang until timeout either.
 */
import test from 'node:test'
import assert from 'node:assert/strict'

import { createApprovalDenier } from '../../../src/host/imp/interactions/approval-source.ts'

function scope() {
  const listeners: Array<{
    name: string
    listener: (request: unknown, next: () => Promise<unknown>) => Promise<unknown>
    options?: { global?: boolean; prepend?: boolean }
  }> = []
  return {
    listeners,
    ctx: {
      on: (
        name: string,
        listener: (request: unknown, next: () => Promise<unknown>) => Promise<unknown>,
        options?: { global?: boolean; prepend?: boolean },
      ) => {
        listeners.push({ name, listener, ...(options === undefined ? {} : { options }) })
        return () => { listeners.splice(listeners.findIndex(item => item.listener === listener), 1) }
      },
    },
  }
}

const ask = (sessionId: string) => ({ agent: { session: { id: sessionId } }, toolName: 'write_file' })

test('助手会话的审批被拒绝，并留一条日志', async () => {
  const logs: string[] = []
  const denier = createApprovalDenier({ sessionIds: () => ['s-im'], log: (_level, event) => { logs.push(event) } })
  const agent = scope()
  assert.equal(denier.attach('s-im', agent.ctx), true)

  const outcome = await agent.listeners[0]!.listener(ask('s-im'), async () => { throw new Error('must not delegate') })
  assert.equal(outcome, 'rejected')
  // Mounting itself is also logged (to help check "did it actually mount"); here we only care about the denial entry.
  assert.deepEqual(logs.filter(event => event === 'escalation-denied'), ['escalation-denied'])
})

test('普通任务会话的审批原样交给下一个 answerer', async () => {
  const denier = createApprovalDenier({ sessionIds: () => ['s-im'] })
  const agent = scope()
  // Attach to the assistant session first, then let a non-assistant session's request pass through the same listener.
  assert.equal(denier.attach('s-im', agent.ctx), true)
  let delegated = 0
  const outcome = await agent.listeners[0]!.listener(ask('s-task'), async () => {
    delegated += 1
    return 'allowed-once'
  })
  assert.equal(outcome, 'allowed-once')
  assert.equal(delegated, 1)
})

test('非助手会话不挂监听', () => {
  const denier = createApprovalDenier({ sessionIds: () => ['s-im'] })
  const agent = scope()
  assert.equal(denier.attach('s-task', agent.ctx), false)
  assert.equal(agent.listeners.length, 0)
})

test('根作用域兜底带 global，只挂一份，卸载后撤销', () => {
  const denier = createApprovalDenier({ sessionIds: () => ['s-im'] })
  const root = scope()
  assert.equal(denier.attachGlobal(root.ctx), true)
  assert.equal(denier.attachGlobal(root.ctx), false)
  assert.equal(root.listeners.length, 1)
  assert.deepEqual(root.listeners[0]?.options, { global: true })
  assert.equal(root.listeners[0]?.name, 'approval/request')
  denier.dispose()
  assert.equal(root.listeners.length, 0)
})
