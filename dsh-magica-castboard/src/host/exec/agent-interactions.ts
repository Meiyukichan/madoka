/**
 * Castboard interaction adapter over the spellbook AgentExecutor registry.
 *
 * The registry is iterated because different sessions may belong to different
 * agents; a session id is the routing key. Answers are deliberately loud: a
 * request nobody claims must surface as an error instead of a silent no-op.
 *
 * @module dsh-magica-castboard/host/exec/agent-interactions
 */
import {
  ensureAgentExecutors,
  type AgentExecutor,
  type AgentInteraction,
  type AgentQuestionAnswerItem,
} from '@meiyukichan/dsh-magica-spellbook/agent'

import type {
  InteractionFace,
  PendingInteraction,
} from './interactions.ts'
import type { InteractionQuestionAnswerItem } from '../../shared/interaction-protocol.ts'

function toPending(item: AgentInteraction): PendingInteraction {
  const raw = item.raw as PendingInteraction['raw'] | undefined
  return {
    id: item.id,
    kind: item.kind,
    sessionId: item.sessionId,
    createdAt: item.createdAt,
    title: item.title,
    body: item.body,
    ...(item.options === undefined || item.options.length === 0 ? {} : { options: item.options }),
    ...(item.optionDetails === undefined || item.optionDetails.length === 0
      ? {}
      : { optionDetails: item.optionDetails }),
    ...(item.multiSelect === true ? { multiSelect: true } : {}),
    ...(raw === undefined ? {} : { raw }),
  }
}

function candidates(ctx: unknown): AgentExecutor[] {
  const registry = ensureAgentExecutors(ctx)
  return registry.list()
    .map(descriptor => registry.get(descriptor.id))
    .filter((executor): executor is AgentExecutor => executor !== undefined)
}

/**
 * Run the answer on the first executor that supports it.
 *
 * Only one agent owns a given session, so a rejection means "not mine" and the
 * next executor is tried; if nobody claims it, the last failure is reported.
 */
async function attempt(
  ctx: unknown,
  run: (executor: AgentExecutor) => Promise<void> | undefined,
): Promise<void> {
  let failure: string | undefined
  let supported = false
  for (const executor of candidates(ctx)) {
    try {
      const pending = run(executor)
      if (pending === undefined) continue
      supported = true
      await pending
      return
    } catch (error) {
      failure = error instanceof Error ? error.message : String(error)
    }
  }
  if (!supported && failure === undefined) throw new Error('no agent executor supports this interaction')
  throw new Error(failure ?? 'the interaction could not be answered')
}

interface RawQuestion {
  id?: string
  question?: string
  header?: string
  options?: readonly { label: string }[]
  multiSelect?: boolean
}

/** Questions of a pending request, in the agent's own shape. */
function questionsOf(item: AgentInteraction | undefined): RawQuestion[] {
  const raw = item?.raw as { questions?: readonly RawQuestion[] } | undefined
  return raw?.questions === undefined ? [] : [...raw.questions]
}

export function createAgentInteractionFace(ctx: unknown): InteractionFace {
  const list = async (kind: 'approval' | 'question'): Promise<readonly PendingInteraction[]> => {
    // Let a read failure propagate: `refreshResult` turns it into `ok:false` and the reporter
    // keeps its previous snapshot. Returning `[]` instead looks like "everything disappeared",
    // which the reporter records as `completed` — permanently closing the interaction for the
    // assigner while the request is still pending.
    const rows = await Promise.all(candidates(ctx).map(async executor => {
      const pending = await executor.listPendingInteractions?.() ?? []
      return pending.filter(item => item.kind === kind).map(toPending)
    }))
    return rows.flat()
  }

  const pendingOf = async (sessionId: string, id: string): Promise<AgentInteraction | undefined> => {
    for (const executor of candidates(ctx)) {
      try {
        const pending = await executor.listPendingInteractions?.() ?? []
        const hit = pending.find(item => item.id === id && item.sessionId === sessionId)
        if (hit !== undefined) return hit
      } catch {
        // Not this executor's session; try the next one.
      }
    }
    return undefined
  }

  return {
    listPendingApprovals: () => list('approval'),
    listPendingQuestions: () => list('question'),
    answerApproval: async input => {
      await attempt(ctx, executor => executor.approvals.answer === undefined
        ? undefined
        : executor.approvals.answer({ ...input, ...(input.note === undefined ? {} : { note: input.note }) }))
    },
    answerQuestion: async input => {
      // The single-value API is keyed by the pending request id, but the answer
      // envelope is keyed by **question id** (a request may contain several).
      const item = await pendingOf(input.sessionId, input.id)
      const questions = questionsOf(item)
      if (questions.length === 0 || questions.some(question => question.id === undefined)) {
        throw new Error('提问已失效：找不到对应的问题 id')
      }
      const picked = new Set(input.selected ?? [])
      // A multi-select submission has only options and no text answer (`answer` is undefined):
      // must be handled here, otherwise `undefined.trim()` throws and the reply is treated as
      // not-found upstream (the card shows expired).
      const text = (input.answer ?? '').trim()
      const answers: AgentQuestionAnswerItem[] = questions.map(question => {
        const selected = (question.options ?? [])
          .map(option => option.label)
          .filter(label => picked.has(label) || (picked.size === 0 && label === text))
        return {
          id: question.id as string,
          selected,
          ...(text === '' || selected.includes(text) ? {} : { custom: text }),
        }
      })
      await attempt(ctx, executor => executor.questions.answer === undefined
        ? undefined
        : executor.questions.answer({ id: input.id, sessionId: input.sessionId, answers }))
    },
    answerQuestionFull: async input => {
      const answers = input.answers.map((item: InteractionQuestionAnswerItem): AgentQuestionAnswerItem => ({
        id: item.questionId,
        selected: item.selected ?? [],
        ...(item.custom === undefined ? {} : { custom: item.custom }),
      }))
      await attempt(ctx, executor => executor.questions.answer === undefined
        ? undefined
        : executor.questions.answer({ id: input.id, sessionId: input.sessionId, answers }))
    },
    cancelQuestion: async input => {
      await attempt(ctx, executor => executor.questions.cancel === undefined
        ? undefined
        : executor.questions.cancel({ id: input.id, sessionId: input.sessionId }))
    },
  }
}
