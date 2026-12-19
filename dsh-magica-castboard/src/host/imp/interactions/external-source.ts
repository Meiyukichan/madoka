/**
 * Expose questions claimed by the assistant host as castboard's "external pending source".
 *
 * Why this step: questions in assistant sessions are claimed by imp itself (blocking questions
 * have no callId, so an external caller cannot fill them; someone must claim). Once claimed, the
 * answer channel is occupied and the DSH-side UI cannot see it. This adapter merges the same
 * items into castboard's `InteractionService.cache`, so —
 *
 * - Session cards, interaction overview, and sidebar badge see them (same cache);
 * - When answered on the DSH side, the answer returns to imp via `external.answer` and settles;
 * - When answered on the legacy chat platform side, `settle()` deletes the cache entry and the DSH
 *   side disappears on the next tick.
 *
 * One dataset, multiple entry points; first answer wins.
 *
 * @module dsh-magica-castboard/host/imp/interactions/external-source
 */
import type { ExternalInteractionSource, PendingInteraction } from '../../exec/interactions.ts'
import type { InteractionClient, InteractionRecord } from './bridge.ts'

/** Convert one pending imp question into castboard's pending-item shape. */
function toPending(item: Extract<InteractionRecord, { kind: 'question' }>): PendingInteraction {
  const first = item.questions[0]
  const options = first?.options ?? []
  return {
    id: item.id,
    kind: 'question',
    sessionId: item.sessionId,
    // The card title is the question itself; without a title bar put the details in body.
    title: first?.question ?? '助手提问',
    body: item.questions.map(question => question.question).join('\n'),
    ...(options.length === 0 ? {} : { options: options.map(option => option.label), optionDetails: options }),
    ...(first?.multiSelect === undefined ? {} : { multiSelect: first.multiSelect }),
    createdAt: item.since,
  }
}

/**
 * Build the adapter.
 *
 * @param client - imp's interaction client (the leg it claims itself).
 * @returns An external source castboard can use directly.
 */
export function createExternalInteractionSource(client: InteractionClient): ExternalInteractionSource {
  return {
    async list() {
      // List questions only: approvals for assistant sessions are always rejected and never enter the pending table, so there is nothing to answer.
      const items = await client.list()
      return items.filter((item): item is Extract<InteractionRecord, { kind: 'question' }> => item.kind === 'question')
        .map(toPending)
    },

    async answer(id, answer, selected) {
      try {
        await client.answerQuestion(id, answer, selected)
        return true
      } catch {
        // No longer pending (answered elsewhere / session ended): the caller treats it as not-found.
        return false
      }
    },

    async cancel(id) {
      try {
        await client.cancelQuestion(id)
        return true
      } catch {
        return false
      }
    },
  }
}
