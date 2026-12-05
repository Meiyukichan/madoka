/**
 * 助手会话的提权审批一律拒绝；非助手会话原样放行。
 *
 * 审批没有待决投影，只能靠 answerer；自己认领之后，DSH 原生恢复的会话也不会挂着等超时。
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
  // 挂载本身也记日志（便于排查「到底挂没挂上」），这里只关心拒绝那一条。
  assert.deepEqual(logs.filter(event => event === 'escalation-denied'), ['escalation-denied'])
})

test('普通任务会话的审批原样交给下一个 answerer', async () => {
  const denier = createApprovalDenier({ sessionIds: () => ['s-im'] })
  const agent = scope()
  // 先挂到助手会话上，再让非助手会话的请求经过同一个监听。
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

test('根作用域兜底带 global + prepend，只挂一份，卸载后撤销', () => {
  const denier = createApprovalDenier({ sessionIds: () => ['s-im'] })
  const root = scope()
  assert.equal(denier.attachGlobal(root.ctx), true)
  assert.equal(denier.attachGlobal(root.ctx), false)
  assert.equal(root.listeners.length, 1)
  // `prepend` matters: cordis runs listeners in registration order and DSH's browser
  // forwarder registers first — without it the browser claims the request and this层 never runs.
  assert.deepEqual(root.listeners[0]?.options, { global: true, prepend: true })
  assert.equal(root.listeners[0]?.name, 'approval/request')
  denier.dispose()
  assert.equal(root.listeners.length, 0)
})
