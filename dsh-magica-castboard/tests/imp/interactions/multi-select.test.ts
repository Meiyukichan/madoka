/**
 * Multi-select submits no text answer.
 *
 * Real crash point: `input.answer.trim()` in `answerQuestion`; multi-select passes only
 * `selected`, so `answer` is undefined → throws → the upper layer treats the reply as not-found
 * and the card shows "expired".
 */
import test from 'node:test'
import assert from 'node:assert/strict'

import { AgentExecutorRegistry } from '@meiyukichan/dsh-magica-spellbook/agent'

import { createAgentInteractionFace } from '../../../src/host/exec/agent-interactions.ts'

const SESSION = 'session-1'
const REQUEST = 'request-1'

interface AnswerCall {
  readonly id: string
  readonly sessionId: string
  readonly answers: readonly unknown[]
}

/** Install a minimal executor: one pending question, with the first question multi-select. */
function makeFace(answerCalls: AnswerCall[]) {
  const pending = {
    id: REQUEST,
    kind: 'question',
    sessionId: SESSION,
    title: '今晚安排',
    body: '今晚安排',
    createdAt: 1,
    multiSelect: true,
    options: ['在家躺平', '出门散步'],
    optionDetails: [{ label: '在家躺平' }, { label: '出门散步' }],
    raw: {
      questions: [
        { id: 'q1', question: '今晚安排', options: [{ label: '在家躺平' }, { label: '出门散步' }], multiSelect: true },
      ],
    },
  }
  const executor = {
    listPendingInteractions: async () => [pending],
    questions: {
      answer: async (input: AnswerCall) => { answerCalls.push(input) },
      cancel: async () => undefined,
    },
    approvals: {},
  }
  const registry = new AgentExecutorRegistry()
  registry.register({ descriptor: { id: 'agent' }, source: 'test', executor } as never)
  const ctx = {
    root: {
      get: (name: string) => (name === 'agentExecutors' ? registry : undefined),
      provide: () => undefined,
    },
  }
  return createAgentInteractionFace(ctx)
}

test('多选提交（answer 为 undefined）能正常落到 executor', async () => {
  const calls: AnswerCall[] = []
  const face = makeFace(calls)

  // Key point: only selected, not answer — this is the real submission shape of the Feishu multi-select card.
  await face.answerQuestion?.({
    id: REQUEST,
    sessionId: SESSION,
    answer: undefined as never,
    selected: ['在家躺平'],
  })

  assert.equal(calls.length, 1)
  assert.deepEqual(calls[0]?.answers, [{ id: 'q1', selected: ['在家躺平'] }])
})

test('纯文本回答仍然作为 custom 提交', async () => {
  const calls: AnswerCall[] = []
  const face = makeFace(calls)

  await face.answerQuestion?.({ id: REQUEST, sessionId: SESSION, answer: '自己做饭' })

  assert.deepEqual(calls[0]?.answers, [{ id: 'q1', selected: [], custom: '自己做饭' }])
})
