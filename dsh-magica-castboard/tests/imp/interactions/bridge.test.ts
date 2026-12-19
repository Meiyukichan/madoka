/**
 * Interaction bridge unit tests: escalation auto-denial, other approvals/questions delivery,
 * disappear → closed, timeout cancellation, and answer forwarding.
 */
import { describe, it } from 'node:test'
import assert from 'node:assert/strict'

import { InteractionBridge, type InteractionClient, type InteractionRecord } from '../../../src/host/imp/interactions/bridge.ts'
import { SessionRegistry } from '../../../src/host/imp/sessions/registry.ts'

function sessions(): SessionRegistry {
  const reg = new SessionRegistry({
    apps: { get: () => ({ appId: 'app-1', templateId: 't' }) as never },
    templates: { get: () => ({ label: 'qq' }) as never },
    tracks: { trackOfIssue: () => ({ appId: 'app-1', track: { trackId: 'track-1' } }) as never },
  })
  reg.rebuild({ revision: 1, links: { 'issue-1': { assigneeSessionId: 's1' } } })
  return reg
}

function fakeClient(items: InteractionRecord[]) {
  const calls: string[] = []
  const client: InteractionClient = {
    async list() {
      return items
    },
    async answerApproval(id, approved, note) {
      calls.push(`approval:${id}:${String(approved)}:${note ?? ''}`)
    },
    async answerQuestion(id, answer, selected) {
      calls.push(`question:${id}:${answer ?? ''}:${(selected ?? []).join(',')}`)
    },
    async cancelQuestion(id) {
      calls.push(`cancel:${id}`)
    },
  }
  return { client, calls }
}

const question = (id: string): InteractionRecord => ({
  kind: 'question',
  id,
  sessionId: 's1',
  since: 1_000,
  questions: [{ question: 'Which one?', options: [{ label: 'A' }, { label: 'B' }] }],
})

const approval = (id: string, reason: string, toolName = 'shell'): InteractionRecord => ({
  kind: 'approval',
  id,
  sessionId: 's1',
  since: 1_000,
  toolName,
  reason,
})

describe('InteractionBridge', () => {
  it('denies escalation approvals without delivering a card', async () => {
    const { client, calls } = fakeClient([approval('a1', 'escalate sandbox to danger-full-access for this command')])
    const delivered: string[] = []
    const bridge = new InteractionBridge({ client, sessions: sessions(), now: () => 2_000 })
    bridge.onInteraction('qq', event => { delivered.push(event.interaction.id) })

    const summary = await bridge.poll()
    assert.equal(summary.denied, 1)
    assert.equal(delivered.length, 0)
    assert.ok(calls[0]?.startsWith('approval:a1:false:'))
  })

  it('denies approvals outright and only delivers questions', async () => {
    // Assistant sessions are read-only: approvals are always auto-denied (write work goes
    // through a child issue), with no card shown to the user.
    const { client, calls } = fakeClient([
      approval('a2', 'run this command?'),
      approval('a3', 'please allow workspace-write'),
      question('q1'),
    ])
    const events: string[] = []
    const bridge = new InteractionBridge({ client, sessions: sessions(), now: () => 2_000 })
    bridge.onInteraction('qq', event => { events.push(`${event.event}:${event.interaction.kind}`) })

    const summary = await bridge.poll()
    assert.equal(summary.requested, 1)
    assert.equal(summary.denied, 2)
    assert.deepEqual(events, ['requested:question'])
    assert.equal(calls.filter(call => call.startsWith('approval:')).length, 2)
  })

  it('forwards question options and keeps the body to the question itself', async () => {
    const { client } = fakeClient([question('q1')])
    const seen: { body: string; options?: readonly { label: string }[] }[] = []
    const bridge = new InteractionBridge({ client, sessions: sessions(), now: () => 2_000 })
    bridge.onInteraction('qq', event => {
      seen.push({ body: event.interaction.body, ...(event.interaction.options === undefined ? {} : { options: event.interaction.options }) })
    })
    await bridge.poll()
    assert.equal(seen[0]?.body, 'Which one?')
    assert.deepEqual(seen[0]?.options?.map(option => option.label), ['A', 'B'])
  })

  it('emits closed when a pending item disappears', async () => {
    const items: InteractionRecord[] = [question('q1')]
    const { client } = fakeClient(items)
    const events: string[] = []
    const bridge = new InteractionBridge({ client, sessions: sessions(), now: () => 2_000 })
    bridge.onInteraction('qq', event => { events.push(`${event.event}:${event.outcome ?? ''}`) })

    await bridge.poll()
    items.length = 0
    const second = await bridge.poll()
    assert.equal(second.closed, 1)
    assert.ok(events.includes('closed:answered'))
  })

  it('expires a pending item after the ttl', async () => {
    const { client, calls } = fakeClient([question('q1')])
    const bridge = new InteractionBridge({ client, sessions: sessions(), now: () => 1_000, ttlMs: 5_000 })
    bridge.onInteraction('qq', () => undefined)
    await bridge.poll()
    // Time has not come yet
    let summary = await bridge.poll()
    assert.equal(summary.expired, 0)
    ;(bridge as unknown as { options: { now: () => number } }).options.now = () => 10_000
    summary = await bridge.poll()
    assert.equal(summary.expired, 1)
    assert.ok(calls.includes('cancel:q1'))
  })

  it('forwards answers and rejects unknown ids', async () => {
    // Approvals were denied at the poll stage and never enter the answerable set; here only the
    // question answer path is verified.
    const { client, calls } = fakeClient([question('q1')])
    const bridge = new InteractionBridge({ client, sessions: sessions(), now: () => 2_000 })
    bridge.onInteraction('qq', () => undefined)
    await bridge.poll()

    assert.equal(await bridge.answer({ interactionId: 'q1', selected: ['A'] }), 'answered')
    assert.equal(await bridge.answer({ interactionId: 'nope', answer: 'x' }), 'not-found')
    assert.equal(await bridge.answer({ interactionId: 'q1', answer: '' }), 'invalid')
    assert.ok(calls.some(call => call.startsWith('question:q1::A')))
  })

  it('cancels a question and reports cancelled', async () => {
    const { client, calls } = fakeClient([question('q1')])
    const events: string[] = []
    const bridge = new InteractionBridge({ client, sessions: sessions(), now: () => 2_000 })
    bridge.onInteraction('qq', event => { events.push(event.outcome ?? event.event) })
    await bridge.poll()

    assert.equal(await bridge.cancel('q1'), 'cancelled')
    assert.ok(calls.includes('cancel:q1'))
    assert.ok(events.includes('cancelled'))
  })

  it('ignores sessions that are not ours', async () => {
    const { client } = fakeClient([{ ...question('q9'), sessionId: 'foreign' }])
    const events: string[] = []
    const bridge = new InteractionBridge({ client, sessions: sessions(), now: () => 2_000 })
    bridge.onInteraction('qq', event => { events.push(event.interaction.id) })
    const summary = await bridge.poll()
    assert.equal(summary.requested, 0)
    assert.deepEqual(events, [])
  })
})
