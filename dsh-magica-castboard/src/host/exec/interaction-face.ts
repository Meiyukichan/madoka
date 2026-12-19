/**
 * Cordis service face for pending interactions.
 *
 * Other host plugins (an IM bridge, for example) read and answer pending
 * interactions **in process** — no HTTP round trip, no host/port, no browser
 * credentials. The web routes in `host/http/routes/magica.ts` stay as they are
 * for the browser; this face is the plugin-to-plugin surface.
 *
 * @module dsh-magica-castboard/host/exec/interaction-face
 */
import type { CommentAnnotationsFace } from '../context/comment-annotation.ts'
import type { InteractionService, PendingInteraction } from './interactions.ts'

/** Service name other plugins read with `ctx.get('castboard')`. */
export const CASTBOARD_SERVICE = 'castboard'

export interface CastboardInteractionOption {
  readonly label: string
  readonly description?: string
}

/** One pending interaction, flattened for consumers that do not know spellbook records. */
export interface CastboardInteraction {
  readonly id: string
  readonly kind: 'approval' | 'question'
  readonly sessionId: string
  /** Approvals: the tool that would run. Questions: a short title. */
  readonly title: string
  /** Approvals: the reason. Questions: the question body. */
  readonly body: string
  readonly options?: readonly CastboardInteractionOption[]
  readonly multiSelect?: boolean
  readonly createdAt: number
}

export interface CastboardInteractionsFace {
  /** Current pending items; empty when no runtime owns the storage lease. */
  list(): Promise<readonly CastboardInteraction[]>
  answerApproval(id: string, approved: boolean, note?: string): Promise<boolean>
  answerQuestion(id: string, answer?: string, selected?: readonly string[]): Promise<boolean>
  cancelQuestion(id: string): Promise<boolean>
}

export interface CastboardService {
  readonly interactions: CastboardInteractionsFace
  /** Narrow face for plugins to attach structured annotations to comments; rendered as siblings of `<comment>`. */
  readonly comments?: CommentAnnotationsFace
}

/** Project spellbook pending items onto the flat shape consumers act on. */
export function interactionRows(items: readonly PendingInteraction[]): readonly CastboardInteraction[] {
  return items.map(item => {
    // `optionDetails` carries descriptions; `options` is the bare label list. Prefer the
    // richer one, but never drop the choices when only labels were supplied.
    const options = item.optionDetails
      ?? item.options?.map(label => ({ label }))
    return {
      id: item.id,
      kind: item.kind,
      sessionId: item.sessionId,
      title: item.title,
      body: item.body,
      ...(options === undefined ? {} : { options }),
      ...(item.multiSelect === undefined ? {} : { multiSelect: item.multiSelect }),
      createdAt: item.createdAt,
    }
  })
}

/**
 * Build the face over a live-ref, so the service can be provided once at apply
 * time while the interaction service itself only exists while this process
 * owns the storage lease.
 */
export function createInteractionsFace(ref: { current?: InteractionService }): CastboardInteractionsFace {
  return {
    async list() {
      const service = ref.current
      if (service === undefined) return []
      try {
        return interactionRows(await service.refresh())
      } catch {
        return []
      }
    },
    async answerApproval(id, approved, note) {
      return await ref.current?.answerApproval(id, approved, note) ?? false
    },
    async answerQuestion(id, answer, selected) {
      return await ref.current?.answerQuestion(id, answer ?? '', selected) ?? false
    },
    async cancelQuestion(id) {
      return await ref.current?.cancelQuestion(id) ?? false
    },
  }
}
