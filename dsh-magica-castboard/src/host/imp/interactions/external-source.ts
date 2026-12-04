/**
 * 把助手宿主认领的提问，暴露成 castboard 的「外部待决来源」。
 *
 * 为什么要这一步：助手会话里的提问由 imp 自己认领（阻塞式提问没有 callId，外部无法回填，
 * 必须有认领者）。认领之后就占住了答案通道，DSH 侧的界面看不到它。这个适配器把同一批条目
 * 并进 castboard 的 `InteractionService.cache`，于是——
 *
 * - 会话内卡片、交互总览、侧栏徽标能看到（读同一份 cache）；
 * - 在 DSH 里点时，答复经 `external.answer` 回到 imp 并结算；
 * - 飞书那边答了，`settle()` 把 cache 里这条删掉，DSH 侧下一拍自然消失。
 *
 * 一份数据、多个入口，谁先答谁生效。
 *
 * @module dsh-magica-castboard/host/imp/interactions/external-source
 */
import type { ExternalInteractionSource, PendingInteraction } from '../../exec/interactions.ts'
import type { InteractionClient, InteractionRecord } from './bridge.ts'

/** 把一条 imp 待决提问转成 castboard 的待决项形状。 */
function toPending(item: Extract<InteractionRecord, { kind: 'question' }>): PendingInteraction {
  const first = item.questions[0]
  const options = first?.options ?? []
  return {
    id: item.id,
    kind: 'question',
    sessionId: item.sessionId,
    // 卡片标题就是问题本身；没有标题栏时把明细放进 body。
    title: first?.question ?? '助手提问',
    body: item.questions.map(question => question.question).join('\n'),
    ...(options.length === 0 ? {} : { options: options.map(option => option.label), optionDetails: options }),
    ...(first?.multiSelect === undefined ? {} : { multiSelect: first.multiSelect }),
    createdAt: item.since,
  }
}

/**
 * 建适配器。
 *
 * @param client - imp 的交互客户端（自己认领的那一路）。
 * @returns castboard 可直接使用的外部来源。
 */
export function createExternalInteractionSource(client: InteractionClient): ExternalInteractionSource {
  return {
    async list() {
      // 只列提问：助手会话的审批恒定拒绝，不进待决表，也就没有可答的项。
      const items = await client.list()
      return items.filter((item): item is Extract<InteractionRecord, { kind: 'question' }> => item.kind === 'question')
        .map(toPending)
    },

    async answer(id, answer, selected) {
      try {
        await client.answerQuestion(id, answer, selected)
        return true
      } catch {
        // 已经不在待决表里（别处答掉了 / 会话结束）：调用方按 not-found 处理。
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
