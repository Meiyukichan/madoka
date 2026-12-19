/**
 * Wiring tests for `installNudge` (fake ctx).
 *
 * Locks down three things that easily break silently in production:
 * 1. The listener must register in the `ctx.inject(['agents'], child => …)` child context —
 *    without a declared inject, `ctx.get('agents')` throws and delivery fails silently (a
 *    candidate cause for the production "nothing gets injected" issue);
 * 2. At the 15th consecutive tool call it **actually calls** `agent.inject`, and the message's
 *    source.kind = `rune-nudge`;
 * 3. Subagent sessions get no injection, and text output resets the count.
 */
import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { installNudge, type NudgeContext, type NudgeEvent, type NudgeSession } from '../src/nudge.ts'

interface Injected { source?: { kind?: string; plugin?: string }; content?: Array<{ text?: string }> }

function makeHarness() {
  const listeners: Array<{ event: string; listener: (session: NudgeSession, event: NudgeEvent) => void }> = []
  const injected: Injected[] = []
  const injectedInto: string[] = []
  const agents = new Map<string, { inject: (message: Injected) => void }>()
  let injectServices: readonly string[] | undefined

  const methods: string[] = []
  const agentFor = (id: string) => {
    const existing = agents.get(id)
    if (existing !== undefined) return existing
    const created = {
      status: 'running' as string,
      steer: (message: Injected) => { methods.push('steer'); injected.push(message); injectedInto.push(id) },
      followup: (message: Injected) => { methods.push('followup'); injected.push(message); injectedInto.push(id) },
      inject: (message: Injected) => { methods.push('inject'); injected.push(message); injectedInto.push(id) },
    }
    agents.set(id, created)
    return created
  }

  const ctx: NudgeContext = {
    effect: callback => callback(),
    on: (event: string, listener: never) => {
      listeners.push({ event, listener })
      return () => {}
    },
    get: (name: 'agents') => (name === 'agents' ? { get: (id: string) => agentFor(id) } : undefined),
    inject: (services, callback) => { injectServices = services; callback(ctx) },
  }

  const emit = (session: NudgeSession, event: NudgeEvent) => {
    for (const entry of listeners) if (entry.event === 'session/event') entry.listener(session, event)
  }

  return {
    ctx, emit, injected, injectedInto, methods,
    agentFor,
    get injectServices() { return injectServices },
  }
}

/** Delivery is deferred (to avoid re-entering while append is published); wait before asserting. */
const flush = (ms = 80) => new Promise(resolve => setTimeout(resolve, ms))

const MAIN: NudgeSession = { id: 'main-1', header: {} }
const SUB: NudgeSession = { id: 'sub-1', header: { origin: 'subagent', parentSession: 'main-1' } }
const toolCall = (seq: number): NudgeEvent => ({ type: 'tool/call', seq, data: {} })
const text = (seq: number): NudgeEvent => ({ type: 'assistant/message', seq, data: { message: { content: [{ type: 'text', text: 'hi' }] } } })

const OPTIONS = { plugin: 'dsh-magica-rune', section: 'rune-nudge', everyToolCalls: 15, remindEvery: 15, skipSubagents: true }

describe('installNudge 接线', () => {
  it('在 inject([agents]) 的子上下文里注册监听', () => {
    const harness = makeHarness()
    installNudge(harness.ctx, () => OPTIONS)
    assert.deepEqual(harness.injectServices, ['agents'])
  })

  it('running 时走 steer 插话（spellbook 的三档投递）', async () => {
    const harness = makeHarness()
    installNudge(harness.ctx, () => OPTIONS)
    for (let i = 1; i <= 15; i++) harness.emit(MAIN, toolCall(i))
    await flush()
    assert.deepEqual(harness.methods, ['steer'], '正在跑的会话只走 steer，不 inject/followup')
  })

  it('非 running 的会话不投递（不 followup、不 inject）', async () => {
    const harness = makeHarness()
    installNudge(harness.ctx, () => OPTIONS)
    harness.agentFor('main-1').status = 'idle'
    for (let i = 1; i <= 15; i++) harness.emit(MAIN, toolCall(i))
    await flush(400)
    assert.deepEqual(harness.methods, [], '没在跑的会话不该被插话')
    assert.equal(harness.injected.length, 0)
  })

  it('第 15 次连续工具调用时注入具名上下文', async () => {
    const harness = makeHarness()
    installNudge(harness.ctx, () => OPTIONS)
    for (let i = 1; i <= 14; i++) harness.emit(MAIN, toolCall(i))
    await flush()
    assert.equal(harness.injected.length, 0, '14 次不应注入')
    harness.emit(MAIN, toolCall(15))
    await flush()
    assert.equal(harness.injected.length, 1, '15 次应注入一次')
    assert.equal(harness.injected[0]?.source?.kind, 'rune-nudge')
    assert.equal(harness.injected[0]?.source?.plugin, 'dsh-magica-rune')
    assert.match(String(harness.injected[0]?.content?.[0]?.text), /15 consecutive tool calls/)
    assert.deepEqual(harness.injectedInto, ['main-1'])
  })

  it('连续语义：只有「真的说了话」才归零，工具块/thinking 不归零', async () => {
    const harness = makeHarness()
    installNudge(harness.ctx, () => OPTIONS)

    for (let i = 1; i <= 10; i++) harness.emit(MAIN, toolCall(i))
    // An assistant/message containing only tool blocks does not count as speaking
    harness.emit(MAIN, { type: 'assistant/message', seq: 11, data: { content: [{ type: 'tool-call', name: 'x' }] } })
    harness.emit(MAIN, { type: 'assistant/message', seq: 12, data: { content: [{ type: 'thinking', text: 'hmm' }] } })
    for (let i = 13; i <= 17; i++) harness.emit(MAIN, toolCall(i))
    await flush()
    assert.equal(harness.injected.length, 1, '10 + 5 = 15 次应触发（中间那些块不算文本）')

    // Only real text in the nested structure counts as speaking (data.message.content)
    const second = makeHarness()
    installNudge(second.ctx, () => OPTIONS)
    for (let i = 1; i <= 14; i++) second.emit(MAIN, toolCall(i))
    second.emit(MAIN, { type: 'assistant/message', seq: 15, data: { message: { content: [{ type: 'text', text: '我来汇报一下' }] } } })
    second.emit(MAIN, toolCall(16))
    await flush()
    assert.equal(second.injected.length, 0, '说过话就归零，1 次不该触发')
    for (let i = 17; i <= 30; i++) second.emit(MAIN, toolCall(i))
    second.emit(MAIN, toolCall(31))
    await flush()
    assert.equal(second.injected.length, 1, '归零后重新数满 15 次才触发')
  })

  it('子代理会话不注入', async () => {
    const harness = makeHarness()
    installNudge(harness.ctx, () => OPTIONS)
    for (let i = 1; i <= 20; i++) harness.emit(SUB, toolCall(i))
    await flush()
    assert.equal(harness.injected.length, 0)
  })

  it('文本输出会清零，之后要重新数满 15 次', async () => {
    const harness = makeHarness()
    installNudge(harness.ctx, () => OPTIONS)
    for (let i = 1; i <= 14; i++) harness.emit(MAIN, toolCall(i))
    harness.emit(MAIN, text(15))
    for (let i = 16; i <= 29; i++) harness.emit(MAIN, toolCall(i))
    await flush()
    assert.equal(harness.injected.length, 0, '清零后 14 次不应注入')
    harness.emit(MAIN, toolCall(30))
    await flush()
    assert.equal(harness.injected.length, 1)
  })

  it('两个会话各自计数，互不影响', async () => {
    const harness = makeHarness()
    installNudge(harness.ctx, () => OPTIONS)
    const other: NudgeSession = { id: 'main-2', header: {} }
    for (let i = 1; i <= 15; i++) harness.emit(MAIN, toolCall(i))
    for (let i = 1; i <= 14; i++) harness.emit(other, toolCall(i))
    await flush()
    assert.equal(harness.injected.length, 1)
    assert.deepEqual(harness.injectedInto, ['main-1'])
    harness.emit(other, toolCall(15))
    await flush()
    assert.deepEqual(harness.injectedInto, ['main-1', 'main-2'])
  })
})
