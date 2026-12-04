import test from 'node:test'
import assert from 'node:assert/strict'

import { ContextReinjector, type PreStepDecision, type ReinjectEntry } from '../../src/host/context/reinject.ts'

const entries: readonly ReinjectEntry[] = [
  { name: 'imp-lark-persona', text: '<persona/>', form: 'instructions' },
  { name: 'imp-lark-protocol', text: '<protocol/>', form: 'instructions' },
]

/** 假 agent ctx：记录 `agent/pre-step` 监听，可手动触发一次 step。 */
function make(options: { ours?: boolean } = {}) {
  const logs: string[] = []
  const listeners: Array<(payload: unknown, next: () => Promise<PreStepDecision>) => Promise<PreStepDecision>> = []
  const sections: Array<{ name: string; order: number; text: string }> = []
  const reinjector = new ContextReinjector({
    routeOf: sessionId => (options.ours === false ? undefined : { appId: 'app-1', trackId: sessionId }),
    render: () => entries,
    agentOf: () => ({
      ctx: {
        on: (name, listener, opts) => {
          assert.equal(name, 'agent/pre-step')
          assert.deepEqual(opts, { prepend: true })
          listeners.push(listener)
          return () => { listeners.splice(listeners.indexOf(listener), 1) }
        },
        systemPrompt: {
          section: input => {
            // 与真实服务一致：同名再挂会抛，正好当「这一段还在不在」的探针。
            if (sections.some(item => item.name === input.name)) throw new Error('already registered')
            sections.push(input)
          },
        },
      },
    }),
    sessionIds: () => ['session-1'],
    log: (level, event) => { logs.push(`${level}:${event}`) },
  })
  return { reinjector, logs, listeners, sections }
}

test('压缩后注册 agent/pre-step 监听', () => {
  const { reinjector, listeners } = make()
  assert.equal(reinjector.onCompaction('s-1'), true)
  assert.equal(listeners.length, 1)
})

test('step 决策里追加三条具名上下文消息（kind = section 名）', async () => {
  const { reinjector, listeners } = make()
  reinjector.onCompaction('s-1')
  const decision = await listeners[0]!({}, async () => ({ kind: 'continue', messages: [{ id: 'base' }] }))
  const messages = (decision.messages ?? []) as Array<{ id?: string; source?: { kind: string; form: string } }>
  assert.equal(messages.length, 3)
  assert.equal(messages[0]?.id, 'base')
  assert.deepEqual(messages.slice(1).map(m => m.source?.kind), ['imp-lark-persona', 'imp-lark-protocol'])
  assert.deepEqual(messages.slice(1).map(m => m.source?.form), ['snapshot', 'snapshot'])
})

test('被 reject 的 step 不消费上下文，留给下一个 step', async () => {
  const { reinjector, listeners } = make()
  reinjector.onCompaction('s-1')
  const rejected = await listeners[0]!({}, async () => ({ kind: 'reject' }))
  assert.equal((rejected.messages ?? []).length, 0)
  const next = await listeners[0]!({}, async () => ({ kind: 'continue', messages: [] }))
  assert.equal((next.messages ?? []).length, 2)
})

test('不是我们的会话一律不投', () => {
  const { reinjector, listeners } = make({ ours: false })
  assert.equal(reinjector.onCompaction('s-x'), false)
  assert.equal(listeners.length, 0)
})

test('每次压缩都能再投一次', () => {
  const { reinjector, listeners } = make()
  assert.equal(reinjector.onCompaction('s-1'), true)
  assert.equal(reinjector.onCompaction('s-1'), true)
  assert.equal(listeners.length, 2)
})

test('系统提示词重建后补挂本会话的段落', () => {
  const { reinjector, sections, logs } = make()
  // 段落已丢：全部补回。
  assert.equal(reinjector.remountSections('s-1'), 2)
  assert.deepEqual(sections.map(s => s.name), ['imp-lark-persona', 'imp-lark-protocol'])
  assert.deepEqual(sections.map(s => s.order), [120, 120])
  assert.ok(logs.includes('info:imp-sections-remounted'))

  // 段落还在：再挂是幂等的，不报错也不重复。
  assert.equal(reinjector.remountSections('s-1'), 0)
  assert.equal(sections.length, 2)
})

test('只丢了一段时只补那一段', () => {
  const { reinjector, sections } = make()
  reinjector.remountSections('s-1')
  sections.splice(sections.findIndex(s => s.name === 'imp-lark-protocol'), 1)
  assert.equal(reinjector.remountSections('s-1'), 1)
  assert.equal(sections.filter(s => s.name === 'imp-lark-protocol').length, 1)
})

test('不是我们的会话不补挂段落', () => {
  const { reinjector, sections } = make({ ours: false })
  assert.equal(reinjector.remountSections('s-x'), 0)
  assert.equal(reinjector.remountAllSessions(), 0)
  assert.equal(sections.length, 0)
})

test('常驻自查：每轮开跑前把丢掉的段落补回来', async () => {
  const { reinjector, sections, listeners } = make()
  // 挂一次就够，重复调用不再挂第二个监听。
  assert.equal(reinjector.ensureSectionsWatch('s-1'), true)
  assert.equal(reinjector.ensureSectionsWatch('s-1'), false)
  assert.equal(listeners.length, 1)

  // 段落本来在：这一轮只是走过场，不重复挂。
  await listeners[0]!({}, async () => ({ kind: 'continue', messages: [] }))
  assert.equal(sections.length, 2)

  // 系统提示词重建把段落清了：下一次开跑前自动补回，不依赖任何事件。
  sections.splice(0)
  await listeners[0]!({}, async () => ({ kind: 'continue', messages: [] }))
  assert.deepEqual(sections.map(item => item.name), ['imp-lark-persona', 'imp-lark-protocol'])
})

test('常驻自查只挂在助手会话上，普通任务会话不监听', () => {
  const { reinjector, listeners } = make({ ours: false })
  assert.equal(reinjector.ensureSectionsWatch('s-task'), false)
  assert.equal(listeners.length, 0)
  reinjector.dispose()
})
