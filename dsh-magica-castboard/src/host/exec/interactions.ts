/**
 * Pending interactions (approvals / questions): expose spellbook's pending interactions
 * to the board and accept answers.
 *
 * Ownership rule: **the session ledger is the only credential**; no in-process shadow
 * table is built — pending interactions survive a process restart and are rediscovered
 * through `listPending*`. No timeout is applied (the user handles them in the UI).
 *
 * @module dsh-magica-castboard/host/exec/interactions
 */
import { eventLog } from '../shared/event-log.ts'
import type { PendingInteractionRecord } from '../model.ts'
import type { InteractionQuestionAnswerItem } from '../../shared/interaction-protocol.ts'

export type InteractionKind = 'approval' | 'question'

/**
 * 外部来源（助手宿主）的 id 前缀。
 *
 * 认领方生成 id 时就带上它；这里据此把答复路由回认领方，而不是交给 spellbook 的 face。
 */
export const EXTERNAL_ID_PREFIX = 'native:'

/** 关闭结果；`answered` 表示有人答过，具体是否 apply 仍以 source host 为准。 */
export type InteractionOutcome = 'answered' | 'cancelled' | 'expired' | 'reporting_disabled' | 'unknown'

/** `refresh` 的成败；`ok:false` 时调用方必须整拍跳过，不能把旧 cache 当“没有 pending”。 */
export interface InteractionRefresh {
  items: readonly PendingInteraction[]
  ok: boolean
}

export interface PendingInteraction {
  id: string
  kind: InteractionKind
  sessionId: string
  /** Optional card the interaction is attached to. */
  taskId?: string
  title: string
  /** Approvals: what would run; questions: the question body. */
  body: string
  options?: readonly string[]
  /** Full option rows, including descriptions. */
  optionDetails?: readonly { label: string; description?: string }[]
  /** Multiple option labels may be selected at once. */
  multiSelect?: boolean
  createdAt: number
  /**
   * The untouched spellbook record. `/state` returns this directly instead of
   * re-projecting it, so flags such as `multiSelect` and option descriptions survive.
   */
  raw?: PendingInteractionRecord
}

/** Spellbook-injected face; absent means the board degrades to empty. */
export interface InteractionFace {
  listPendingApprovals?: () => Promise<readonly PendingInteraction[]>
  listPendingQuestions?: () => Promise<readonly PendingInteraction[]>
  // sessionId is part of the wire input: the bridge indexes pending work by session.
  answerApproval?: (input: { id: string; sessionId: string; approved: boolean; note?: string }) => Promise<void>
  answerQuestion?: (input: { id: string; sessionId: string; answer: string; selected?: readonly string[] }) => Promise<void>
  /** Full per-question answers (bridge/tool path); the panel keeps the single-answer method. */
  answerQuestionFull?: (input: {
    id: string
    sessionId: string
    answers: readonly InteractionQuestionAnswerItem[]
  }) => Promise<void>
  cancelQuestion?: (input: { id: string; sessionId: string }) => Promise<void>
}

/**
 * 同包内其它子系统（助手宿主）认领的待决项。
 *
 * 一份数据、多个入口：这些条目与 `face` 的条目合并进同一份 `cache`，于是会话内卡片、
 * 交互总览、侧栏徽标、飞书卡片看到的是同一批东西；应答也走同一组方法，谁先答谁生效
 * （`settle()` 把 cache 里那条删掉，另一边下一拍自然消失）。
 */
export interface ExternalInteractionSource {
  /** 当前认领的待决项（提问）。 */
  list(): Promise<readonly PendingInteraction[]>
  /** 回答一条；`false` 表示已经不在待决表里（别处答掉了）。 */
  answer(id: string, answer: string, selected?: readonly string[]): Promise<boolean>
  cancel(id: string): Promise<boolean>
}

export interface InteractionDeps {
  face?: InteractionFace
  /** 助手宿主认领的待决项；与 `face` 并列，缺省表示没有。 */
  external?: ExternalInteractionSource
  now: () => number
  /** Fallback used to attach interactions to cards when they carry no taskId. */
  taskIdOfSession?: (sessionId: string) => string | undefined
  /**
   * 这条待决项是不是「我们自己的」：按 issue → link.assigneeSessionId → sessionId 比对，
   * 与 reporter 的 `reportable()` 同一套规则。
   *
   * 没有它，imp 只能用自己的会话路由判断归属；审批常常先于会话登记到达，
   * 会被误判成别人的、一直挂在面板上。缺省视为自己的（保留旧行为）。
   */
  ownsInteraction?: (item: { sessionId: string; taskId?: string }) => boolean
}

export class InteractionService {
  private readonly deps: InteractionDeps
  private cache: PendingInteraction[] = []
  /** 本地已观察到的关闭结果；只写第一次，重启后丢失，由 projection 兜底。 */
  private readonly outcomes = new Map<string, InteractionOutcome>()

  constructor(deps: InteractionDeps) {
    this.deps = deps
  }

  /** Rides on `/state`; no polling of its own. */
  async refresh(): Promise<readonly PendingInteraction[]> {
    return (await this.refreshResult()).items
  }

  /**
   * 带成败的刷新：reporter/coordinator 只能在这返回 `ok:true` 时做 diff，
   * 否则一次读失败会把全部 pending 误判成 completed。
   */
  async refreshResult(): Promise<InteractionRefresh> {
    const face = this.deps.face
    const external = this.deps.external
    if (face === undefined && external === undefined) {
      // No authority at all: do not keep showing a snapshot nobody can answer.
      this.cache = []
      return { items: this.cache, ok: false }
    }
    try {
      const [approvals, questions, claimed] = await Promise.all([
        face?.listPendingApprovals?.() ?? Promise.resolve([]),
        face?.listPendingQuestions?.() ?? Promise.resolve([]),
        external?.list() ?? Promise.resolve([]),
      ])
      this.cache = [...approvals, ...questions, ...claimed]
        .map(item => ({
          ...item,
          taskId: item.taskId ?? this.deps.taskIdOfSession?.(item.sessionId),
        }))
        // 只保留「这条 issue 的执行会话就是它」的待决项：
        // 归属判错会让别的会话的审批被当成我们的（面板常亮 / 被误拒）。
        .filter(item => this.deps.ownsInteraction?.(item) ?? true)
      return { items: this.cache, ok: true }
    } catch (error) {
      // Keep the last snapshot on a failed read (do not blank the UI), but report failure.
      // A silent freeze left no trace of why the pending list stopped updating.
      eventLog('warn', 'interactions-refresh-failed',
        error instanceof Error ? error.message : String(error))
      return { items: this.cache, ok: false }
    }
  }

  list(): readonly PendingInteraction[] {
    return this.cache
  }

  /** Record the close and drop the cached row in one place. */
  private settle(id: string, outcome: InteractionOutcome): void {
    this.noteOutcome(id, outcome)
    this.cache = this.cache.filter(item => item.id !== id)
  }

  /** 记录一次关闭结果；先到先得，不覆盖 `answerRemote` 写入的 answered。 */
  noteOutcome(id: string, outcome: InteractionOutcome): void {
    if (id === '' || this.outcomes.has(id)) return
    this.outcomes.set(id, outcome)
  }

  outcomeOf(id: string): InteractionOutcome | undefined {
    return this.outcomes.get(id)
  }

  /** 取走结果（Coordinator 发 completed 后调用）。 */
  takeOutcome(id: string): InteractionOutcome | undefined {
    const outcome = this.outcomes.get(id)
    this.outcomes.delete(id)
    return outcome
  }

  ofTask(taskId: string): readonly PendingInteraction[] {
    return this.cache.filter(item => item.taskId === taskId)
  }

  async answerApproval(id: string, approved: boolean, note?: string): Promise<boolean> {
    const target = this.cache.find(item => item.id === id && item.kind === 'approval')
    if (target === undefined) return false
    const face = this.deps.face
    if (face?.answerApproval === undefined) return false
    await face.answerApproval({ id, sessionId: target.sessionId, approved, note })
    this.settle(id, 'answered')
    return true
  }

  async answerQuestion(id: string, answer: string, selected?: readonly string[]): Promise<boolean> {
    const target = this.cache.find(item => item.id === id && item.kind === 'question')
    if (target === undefined) return false
    // 助手宿主认领的提问：它自己握着答案通道，转给它结算。
    const external = this.deps.external
    if (external !== undefined && this.isExternal(id)) {
      const accepted = await external.answer(id, answer ?? '', selected)
      if (accepted) this.settle(id, 'answered')
      return accepted
    }
    const face = this.deps.face
    if (face?.answerQuestion === undefined) return false
    await face.answerQuestion({
      id,
      sessionId: target.sessionId,
      answer: answer ?? '',
      ...(selected === undefined ? {} : { selected }),
    })
    this.settle(id, 'answered')
    return true
  }

  /**
   * 这条 id 是不是外部来源的。
   *
   * 认领方已经写好了前缀（助手宿主用 `native:`），这里只比对；没有外部来源时恒为 false。
   */
  private isExternal(id: string): boolean {
    return this.deps.external !== undefined && id.startsWith(EXTERNAL_ID_PREFIX)
  }

  /**
   * Apply a remote answer without requiring `/state` to have populated the cache.
   *
   * @returns `true` when the face accepted it; `false` when the interaction is gone or
   *   the kind/identity does not match (the caller treats it as stale).
   * @throws When the face rejects (bridge retries next tick).
   */
  async answerRemote(input: {
    interactionId: string
    sessionId: string
    kind: InteractionKind
    decision?: 'allowed-once' | 'rejected'
    note?: string
    answers?: readonly InteractionQuestionAnswerItem[]
  }): Promise<boolean> {
    const face = this.deps.face
    if (face === undefined) return false

    const find = (): PendingInteraction | undefined =>
      this.cache.find(item => item.id === input.interactionId && item.sessionId === input.sessionId)
    let target = find()
    if (target === undefined) {
      const refresh = await this.refreshResult()
      if (!refresh.ok) return false
      target = find()
    }
    if (target === undefined || target.kind !== input.kind) return false

    if (input.kind === 'approval') {
      if (face.answerApproval === undefined || input.decision === undefined) return false
      await face.answerApproval({
        id: input.interactionId,
        sessionId: input.sessionId,
        approved: input.decision === 'allowed-once',
        ...(input.note === undefined ? {} : { note: input.note }),
      })
    } else {
      if (face.answerQuestionFull === undefined || input.answers === undefined) return false
      await face.answerQuestionFull({
        id: input.interactionId,
        sessionId: input.sessionId,
        answers: input.answers,
      })
    }

    this.settle(input.interactionId, 'answered')
    return true
  }

  async cancelQuestion(id: string): Promise<boolean> {
    const target = this.cache.find(item => item.id === id && item.kind === 'question')
    if (target === undefined) return false
    const external = this.deps.external
    if (external !== undefined && this.isExternal(id)) {
      const accepted = await external.cancel(id)
      if (accepted) this.settle(id, 'cancelled')
      return accepted
    }
    const face = this.deps.face
    if (face?.cancelQuestion === undefined) return false
    await face.cancelQuestion({ id, sessionId: target.sessionId })
    this.settle(id, 'cancelled')
    return true
  }
}
