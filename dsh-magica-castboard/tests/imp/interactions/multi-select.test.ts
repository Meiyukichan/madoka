/**
 * 多选提交没有文本答案。
 *
 * 实测崩溃点：`answerQuestion` 里 `input.answer.trim()`，多选只传 `selected`，
 * `answer` 是 undefined → 抛错 → 上层把答复当成 not-found，卡片显示「已过期」。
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

/** 装一个最小 executor：一条待决提问，第一问多选。 */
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

  // 关键：只给 selected，不给 answer —— 这就是飞书多选卡片的真实提交形态。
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
