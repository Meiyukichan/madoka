/**
 * Merge multiple interaction sources into one entry point.
 *
 * Assistant sessions have two ways of being driven, so pending items have two sources:
 * - Turns driven by castboard / agent-dsh → their pending tables (the one `bridge` has always used);
 * - Sessions restored by DSH itself (opened from the sidebar after restart) → DSH's native `userQuestions` projection.
 *
 * The two are mutually exclusive: when agent-dsh takes over questions, the native service never
 * receives the request, and vice versa. Reading both merged covers both driving modes, and
 * answers route back to the source by {@link InteractionClient.owns}.
 *
 * @module dsh-magica-castboard/host/imp/interactions/compose
 */
import type { InteractionClient, InteractionRecord } from './bridge.ts'

/** How one source's fetch failure is recorded (one broken source must not bring down the whole list). */
export interface ComposeOptions {
  readonly log?: (level: 'warn', event: string, detail: string) => void
}

export function composeInteractionClients(
  clients: readonly InteractionClient[],
  options: ComposeOptions = {},
): InteractionClient {
  const ownerOf = (id: string): InteractionClient | undefined =>
    clients.find(client => client.owns?.(id) === true)
    // A source without `owns` is a fallback: claims every id nobody claimed (historically a single fallback source).
    ?? clients.find(client => client.owns === undefined)

  return {
    async list() {
      const merged: InteractionRecord[] = []
      const seen = new Set<string>()
      let read = 0
      for (const client of clients) {
        // Skip a source that is not ready: it contributes neither entries nor "no pending".
        if (client.ready?.() === false) continue
        let items: readonly InteractionRecord[] = []
        try {
          items = await client.list()
        } catch (error) {
          // One source failed: log and continue so other sources can still contribute.
          options.log?.('warn', 'interaction-source-failed', error instanceof Error ? error.message : String(error))
          continue
        }
        read += 1
        for (const item of items) {
          if (seen.has(item.id)) continue
          seen.add(item.id)
          merged.push(item)
        }
      }
      // No source was readable: this **must not** be treated as empty, or the bridge would mark already-pushed cards as handled.
      // Throw so the bridge skips this tick (it catches and does no settlement).
      if (read === 0 && clients.length > 0) throw new Error('no interaction source is readable')
      return merged
    },

    async answerApproval(id, approved, note) {
      const client = ownerOf(id)
      if (client === undefined) throw new Error(`no interaction source owns ${id}`)
      await client.answerApproval(id, approved, note)
    },

    async answerQuestion(id, answer, selected) {
      const client = ownerOf(id)
      if (client === undefined) throw new Error(`no interaction source owns ${id}`)
      await client.answerQuestion(id, answer, selected)
    },

    async cancelQuestion(id) {
      const client = ownerOf(id)
      if (client === undefined) throw new Error(`no interaction source owns ${id}`)
      await client.cancelQuestion(id)
    },
  }
}
