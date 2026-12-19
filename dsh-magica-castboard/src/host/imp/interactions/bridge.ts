/**
 * Interaction bridge: translate castboard's pending items into events sent out, and send user answers back.
 *
 * Policy (docs §7.6):
 * - **Escalation approvals are always rejected**, with the explanation "assistant sessions are read-only", and no card is pushed;
 * - Other approvals and questions are pushed to integration plugins;
 * - Timeout (10 minutes) auto-cancels / rejects, so a session never hangs.
 *
 * Read-only HTTP list; does not import any magica implementation (module-level bridges are unreadable across replicas).
 *
 * @module dsh-magica-castboard/host/imp/interactions/bridge
 */
import type { SessionRoute, SessionRegistry } from '../sessions/registry.ts'

export interface InteractionQuestion {
  readonly id?: string
  readonly question?: string
  readonly options?: readonly { readonly label: string; readonly description?: string }[]
  readonly multiSelect?: boolean
}

export type InteractionRecord =
  | {
      readonly kind: 'question'
      readonly id: string
      readonly sessionId: string
      readonly since: number
      readonly questions: readonly InteractionQuestion[]
    }
  | {
      readonly kind: 'approval'
      readonly id: string
      readonly sessionId: string
      readonly since: number
      readonly toolName: string
      readonly reason?: string
    }

export interface InteractionClient {
  list(): Promise<readonly InteractionRecord[]>
  answerApproval(id: string, approved: boolean, note?: string): Promise<void>
  answerQuestion(id: string, answer?: string, selected?: readonly string[]): Promise<void>
  cancelQuestion(id: string): Promise<void>
  /**
   * Whether this id was issued by this source.
   *
   * Multiple sources can be combined (the host's own pending table + other sources): ids are
   * independent, and the combiner uses this to route answers back to the right source. Omitted
   * means "fallback source", claiming ids nobody else claimed.
   */
  readonly owns?: (id: string) => boolean
  /**
   * Whether this source is currently readable.
   *
   * **Not ready ≠ no pending**: conflating them would make the bridge mark already-pushed cards as
   * handled, so the user's click does nothing. The combiner skips unready sources directly, and
   * skips the whole tick when none is ready.
   */
  readonly ready?: () => boolean
}

export interface ImpInteractionEvent {
  readonly event: 'requested' | 'closed'
  readonly sessionId?: string
  readonly appId?: string
  readonly trackId?: string
  readonly label?: string
  readonly interaction: {
    readonly id: string
    readonly kind: 'approval' | 'question'
    readonly title: string
    readonly body: string
    readonly options?: readonly { readonly label: string; readonly description?: string }[]
    readonly multiSelect?: boolean
    readonly createdAt: number
  }
  readonly outcome?: 'answered' | 'rejected' | 'cancelled' | 'expired'
}

export type ImpInteractionDeliver = (event: ImpInteractionEvent) => Promise<void> | void

export interface InteractionBridgeOptions {
  readonly client: InteractionClient
  readonly sessions: SessionRegistry
  readonly now?: () => number
  /** How long a question/approval counts as timed out (ms); default 10 minutes. */
  readonly ttlMs?: number
  readonly log?: (level: 'info' | 'warn', event: string, detail: string) => void
}

export interface InteractionPollSummary {
  readonly requested: number
  readonly closed: number
  readonly denied: number
  readonly expired: number
}

const DEFAULT_TTL_MS = 10 * 60_000

export class InteractionBridge {
  private readonly options: InteractionBridgeOptions
  private readonly deliverers = new Map<string, ImpInteractionDeliver>()
  private readonly known = new Map<string, { sessionId: string; kind: 'approval' | 'question'; at: number }>()
  private readonly ttlMs: number
  private lastTickLog = 0

  constructor(options: InteractionBridgeOptions) {
    this.options = options
    this.ttlMs = options.ttlMs ?? DEFAULT_TTL_MS
  }

  onInteraction(label: string, deliver: ImpInteractionDeliver): () => void {
    if (this.deliverers.has(label)) throw new Error(`interaction deliverer already registered: ${label}`)
    this.deliverers.set(label, deliver)
    return () => {
      if (this.deliverers.get(label) === deliver) this.deliverers.delete(label)
    }
  }

  /** One tick: list → filter own sessions → reject escalations / push others / close disappeared / cancel timeouts. */
  async poll(): Promise<InteractionPollSummary> {
    let items: readonly InteractionRecord[]
    try {
      items = await this.options.client.list()
    } catch (error) {
      this.log('warn', 'interaction-poll-failed', errorText(error))
      return { requested: 0, closed: 0, denied: 0, expired: 0 }
    }

    // One sorting pass: approvals are rejected directly (assistant sessions are read-only; to write, dispatch a child issue); questions go to delivery.
    // Ownership comes from castboard's relation table (issueId → assigneeSessionId, see SessionRegistry.rebuild),
    // other sessions are neither rejected nor delivered for on their behalf.
    const ours = new Map<string, InteractionRecord>()
    const approvals: Array<Extract<InteractionRecord, { kind: 'approval' }>> = []
    for (const item of items) {
      if (!this.options.sessions.isOurs(item.sessionId)) continue
      if (item.kind === 'approval') approvals.push(item)
      else ours.set(item.id, item)
    }

    {
      // A heartbeat every 30s (including items=0): otherwise "polling is not running" and "no pending items" are indistinguishable in logs.
      const at = (this.options.now ?? (() => Date.now()))()
      if (at - this.lastTickLog >= 30_000 || items.length > 0) {
        this.lastTickLog = at
        this.log('info', 'interaction-seen', `items=${String(items.length)} ours=${String(ours.size + approvals.length)} known=${String(this.known.size)}`)
      }
    }
    let requested = 0
    let closed = 0
    let denied = 0
    let expired = 0

    for (const item of approvals) {
      try {
        // DSH approval answers are only `allowed-once | rejected | cancelled | unavailable`,
        // **no rejection reason channel**: an explanation passed in never reaches the model (it sees DSH's default copy).
        // The rule "assistant sessions are read-only; to write, dispatch a child issue" is carried by the protocol's <permission>.
        await this.options.client.answerApproval(item.id, false)
        denied += 1
        this.log('warn', 'escalation-denied', `${item.toolName}: ${item.reason ?? ''}`)
      } catch (error) {
        this.log('warn', 'interaction-answer-failed', `${item.id}: ${errorText(error)}`)
      }
    }

    for (const [id, item] of ours) {
      // `known` only serves questions: dedup delivery + send closed when a pending disappears.
      if (this.known.has(id)) continue
      const delivered = await this.deliver(item, 'requested')
      if (!delivered) continue
      this.known.set(id, { sessionId: item.sessionId, kind: item.kind, at: item.since })
      requested += 1
    }

    const now = this.options.now ?? (() => Date.now())
    for (const [id, record] of [...this.known]) {
      const item = ours.get(id)
      if (item !== undefined) {
        if (now() - record.at > this.ttlMs) {
          await this.expire(item)
          this.known.delete(id)
          expired += 1
        }
        continue
      }
      this.known.delete(id)
      await this.deliverRecord(id, record, 'answered')
      closed += 1
    }

    return { requested, closed, denied, expired }
  }

  /** User answer: `approved` for approvals, `answer` or `selected` for questions. */
  async answer(input: {
    interactionId: string
    approved?: boolean
    answer?: string
    selected?: readonly string[]
  }): Promise<'answered' | 'not-found' | 'invalid'> {
    const record = this.known.get(input.interactionId)
    if (record === undefined) return 'not-found'
    try {
      if (record.kind === 'approval') {
        if (typeof input.approved !== 'boolean') return 'invalid'
        await this.options.client.answerApproval(input.interactionId, input.approved)
      } else {
        // A multi-select card submits only options with no text answer: `answer` may be undefined; pass an empty string on.
        if ((input.answer ?? '') === '' && (input.selected ?? []).length === 0) return 'invalid'
        await this.options.client.answerQuestion(input.interactionId, input.answer ?? '', input.selected)
      }
      this.log('info', 'interaction-answered', input.interactionId)
      return 'answered'
    } catch (error) {
      this.log('warn', 'interaction-answer-failed', `${input.interactionId}: ${errorText(error)}`)
      return 'not-found'
    }
  }

  async cancel(interactionId: string): Promise<'cancelled' | 'not-found'> {
    const record = this.known.get(interactionId)
    if (record === undefined) return 'not-found'
    try {
      if (record.kind === 'question') await this.options.client.cancelQuestion(interactionId)
      this.known.delete(interactionId)
      await this.deliverRecord(interactionId, record, 'cancelled')
      return 'cancelled'
    } catch {
      return 'not-found'
    }
  }

  private async expire(item: InteractionRecord): Promise<void> {
    try {
      if (item.kind === 'question') await this.options.client.cancelQuestion(item.id)
      else await this.options.client.answerApproval(item.id, false, 'timeout')
      this.log('warn', 'interaction-timeout', item.id)
    } catch (error) {
      this.log('warn', 'interaction-expire-failed', `${item.id}: ${errorText(error)}`)
    }
    await this.deliver(item, 'closed', 'expired')
  }

  private async deliver(
    item: InteractionRecord,
    event: 'requested' | 'closed',
    outcome?: ImpInteractionEvent['outcome'],
  ): Promise<boolean> {
    const route = this.options.sessions.resolve(item.sessionId)
    return await this.deliverTo(route, item, event, outcome)
  }

  private async deliverRecord(
    id: string,
    record: { sessionId: string; kind: 'approval' | 'question' },
    outcome: ImpInteractionEvent['outcome'],
  ): Promise<void> {
    const route = this.options.sessions.resolve(record.sessionId)
    await this.deliverTo(route, undefined, 'closed', outcome, { id, ...record })
  }

  private async deliverTo(
    route: SessionRoute | undefined,
    item: InteractionRecord | undefined,
    event: 'requested' | 'closed',
    outcome?: ImpInteractionEvent['outcome'],
    record?: { id: string; sessionId: string; kind: 'approval' | 'question' },
  ): Promise<boolean> {
    if (route === undefined) return false
    const deliver = this.deliverers.get(route.label)
    if (deliver === undefined) {
      this.log('warn', 'interaction-unbound', route.label)
      return false
    }
    const payload: ImpInteractionEvent = {
      event,
      sessionId: route.sessionId,
      appId: route.appId,
      trackId: route.trackId,
      label: route.label,
      interaction: {
        id: item?.id ?? record?.id ?? 'unknown',
        kind: item?.kind ?? record?.kind ?? 'question',
        title: item === undefined ? 'closed' : interactionTitle(item),
        body: item === undefined ? '' : interactionBody(item),
        // Options must be passed separately: integration plugins need them to render clickable single/multi-select controls.
        // Previously only the options were concatenated into body, so cards had no buttons (hit in production).
        ...(item?.kind === 'question' && item.questions[0]?.options !== undefined
          ? {
              options: item.questions[0].options.map(option => ({
                label: option.label,
                ...(option.description === undefined ? {} : { description: option.description }),
              })),
            }
          : {}),
        ...(item?.kind === 'question' && item.questions[0]?.multiSelect === true ? { multiSelect: true } : {}),
        createdAt: item?.since ?? 0,
      },
      ...(outcome === undefined ? {} : { outcome }),
    }
    try {
      await deliver(payload)
      this.log('info', event === 'requested' ? 'interaction-requested' : 'interaction-closed', payload.interaction.id)
      return true
    } catch (error) {
      this.log('warn', 'interaction-deliver-failed', errorText(error))
      return false
    }
  }

  private log(level: 'info' | 'warn', event: string, detail: string): void {
    this.options.log?.(level, event, detail)
  }
}

function interactionTitle(item: InteractionRecord): string {
  return item.kind === 'approval' ? `approval: ${item.toolName}` : (item.questions[0]?.question ?? 'question')
}

function interactionBody(item: InteractionRecord): string {
  if (item.kind === 'approval') return item.reason ?? ''
  // Put only the question itself: options go in the `options` field (concatenating them into body duplicates them and yields no buttons).
  return item.questions[0]?.question ?? ''
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
