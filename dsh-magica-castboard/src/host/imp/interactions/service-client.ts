/**
 * In-process client for interactions: calls the service face castboard exposes through Cordis directly.
 *
 * Why not HTTP: castboard's `/api/castboard/*` goes through DSH's connection guard (browser
 * credentials), which host plugins do not have; while `ctx.get('castboard')` is an in-process
 * call with no host, port, or auth issues. Structural types live on the imp side; imp does not
 * import castboard's implementation (§7.6).
 *
 * @module dsh-magica-castboard/host/imp/interactions/service-client
 */
import type { InteractionClient, InteractionRecord } from './bridge.ts'

/** Pending items exposed by castboard (flat structure, decoupled from spellbook records). */
export interface CastboardInteractionItem {
  readonly id: string
  readonly kind: 'approval' | 'question'
  readonly sessionId: string
  readonly title: string
  readonly body: string
  /**
   * Options: **either shape may appear**.
   *
   * castboard's `PendingInteraction.options` is a plain array of label strings, while the variant
   * with descriptions lives in `optionDetails`. Consumers must not assume objects — it was once
   * passed through as objects, and card options rendered as blank boxes; clicking submitted no
   * valid answer (the server rejects an empty answer and the card shows expired).
   */
  readonly options?: readonly (string | { readonly label: string; readonly description?: string })[]
  readonly optionDetails?: readonly { readonly label: string; readonly description?: string }[]
  readonly multiSelect?: boolean
  readonly createdAt: number
}

/**
 * Normalize both option shapes into `{ label, description? }[]`, dropping empty labels.
 *
 * @param item - Pending item.
 * @returns Renderable option rows.
 */
function optionRowsOf(item: CastboardInteractionItem): { label: string; description?: string }[] {
  const rows: { label: string; description?: string }[] = []
  for (const entry of item.optionDetails ?? item.options ?? []) {
    if (typeof entry === 'string') {
      const label = entry.trim()
      if (label !== '') rows.push({ label })
      continue
    }
    const label = typeof entry.label === 'string' ? entry.label.trim() : ''
    if (label === '') continue
    rows.push({ label, ...(typeof entry.description === 'string' && entry.description !== '' ? { description: entry.description } : {}) })
  }
  return rows
}

/** Structural type of `ctx.get('castboard')` (provided by castboard; falls back to HTTP when missing). */
export interface CastboardInteractionsFace {
  readonly interactions?: {
    list(): Promise<readonly CastboardInteractionItem[]>
    answerApproval(id: string, approved: boolean, note?: string): Promise<boolean>
    answerQuestion(id: string, answer?: string, selected?: readonly string[]): Promise<boolean>
    cancelQuestion(id: string): Promise<boolean>
  }
}

/** Flat record → the `InteractionRecord` the interaction bridge knows. */
export function toInteractionRecord(item: CastboardInteractionItem): InteractionRecord {
  // The approval's `body` is filled by the integration layer and has appeared as an object/undefined;
  // normalize it to a string here, otherwise `body.trim()` throws during polling and the whole list
  // (including questions) is dropped.
  const body = typeof item.body === 'string' ? item.body : ''
  const title = typeof item.title === 'string' ? item.title : ''
  if (item.kind === 'approval') {
    return {
      kind: 'approval',
      id: item.id,
      sessionId: item.sessionId,
      since: item.createdAt,
      toolName: title,
      ...(body.trim() === '' ? {} : { reason: body }),
    }
  }
  // Options must become `{ label, description? }`: the host gives a plain label array, and
  // passing it through makes integrators read `option.label` as undefined (cards render blank);
  // clicking then submits no valid `selected` (the server rejects an empty answer and the card shows expired).
  const optionRows = optionRowsOf(item)
  return {
    kind: 'question',
    id: item.id,
    sessionId: item.sessionId,
    since: item.createdAt,
    questions: [{
      id: item.id,
      question: body,
      ...(optionRows.length === 0 ? {} : { options: optionRows }),
      ...(item.multiSelect === undefined ? {} : { multiSelect: item.multiSelect }),
    }],
  }
}

/** Implement the interaction-bridge client with castboard's service face. Failed answers (false) are treated as throws and logged by the bridge. */
export function createServiceInteractionClient(face: NonNullable<CastboardInteractionsFace['interactions']>): InteractionClient {
  return {
    async list() {
      return (await face.list()).map(toInteractionRecord)
    },
    async answerApproval(id, approved, note) {
      if (!await face.answerApproval(id, approved, note)) throw new Error(`approval not found: ${id}`)
    },
    async answerQuestion(id, answer, selected) {
      if (!await face.answerQuestion(id, answer, selected)) throw new Error(`question not found: ${id}`)
    },
    async cancelQuestion(id) {
      if (!await face.cancelQuestion(id)) throw new Error(`question not found: ${id}`)
    },
  }
}

export type InteractionSource = 'service' | 'http'

/**
 * Decide the route on each call: castboard's service is lazily created (its runtime waits for
 * the storage lease), so it may not be provided at assembly time; the choice cannot be fixed
 * during apply.
 */
export function createPreferringInteractionClient(input: {
  readonly service: () => InteractionClient | undefined
  /** HTTP fallback; lazily evaluated (the web service may not be listening at assembly time). */
  readonly fallback?: () => InteractionClient | undefined
  readonly onChange?: (source: InteractionSource) => void
}): InteractionClient | undefined {
  /** `ctx.get` may throw when the host is not ready: treat it as "service not there yet". */
  const lookup = (): InteractionClient | undefined => {
    try {
      return input.service()
    } catch {
      return undefined
    }
  }
  const fallbackOf = (): InteractionClient | undefined => {
    try {
      return input.fallback?.()
    } catch {
      return undefined
    }
  }

  if (input.fallback === undefined && lookup() === undefined) return undefined
  let last: InteractionSource | undefined

  const pick = (): InteractionClient => {
    const service = lookup()
    const source: InteractionSource = service === undefined ? 'http' : 'service'
    if (source !== last) {
      last = source
      input.onChange?.(source)
    }
    const client = service ?? fallbackOf()
    if (client === undefined) throw new Error('interaction-unavailable')
    return client
  }

  return {
    async list() {
      return await pick().list()
    },
    async answerApproval(id, approved, note) {
      await pick().answerApproval(id, approved, note)
    },
    async answerQuestion(id, answer, selected) {
      await pick().answerQuestion(id, answer, selected)
    },
    async cancelQuestion(id) {
      await pick().cancelQuestion(id)
    },
  }
}
