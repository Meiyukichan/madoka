/**
 * Same-origin `fetch` transport: list + three answer endpoints, unified envelope unwrapping.
 *
 * Path constants and the host route are **from the same source** (both in `shared/interaction.ts`), so the two sides
 * never drift by each writing their own.
 *
 * @module dsh-magica-spellbook/client/panel/transport
 */

import {
  INTERACTION_PATHS,
  INTERACTION_PREFIX,
  type InteractionAnswerItem,
  type InteractionEnvelope,
  type PendingInteractionRecord,
} from '../../shared/interaction.ts'
import type { InteractionActions, InteractionResult } from './carrier.ts'

/** Request timeout. */
const TIMEOUT_MS = 10_000

/** Browser-side transport surface. */
export interface InteractionTransport extends InteractionActions {
  /** Fetch the list; **throws** on failure (read operations are not folded into a Result). */
  list(): Promise<PendingInteractionRecord[]>
}

interface TransportOptions {
  prefix?: string
}

function urlOf(prefix: string, path: string): string {
  return `${prefix}${path}`
}

async function unwrap<T>(response: Response): Promise<T> {
  // One unwrap helper handles everything (d.md:86): **check the envelope first** — 4xx/5xx can carry a full envelope too
  // (`forbidden: nope` is far more useful than `HTTP 403`); only fall back to the status text when no envelope is
  // available, so 405 / a bare host 400 does not turn into `Unexpected end of JSON input`
  const text = await response.text()
  let envelope: InteractionEnvelope<T> | undefined
  try {
    const parsed = JSON.parse(text) as unknown
    if (typeof parsed === 'object' && parsed !== null && 'ok' in parsed) {
      envelope = parsed as InteractionEnvelope<T>
    }
  } catch {
    envelope = undefined
  }
  if (envelope !== undefined) {
    if (envelope.ok) return envelope.value
    throw new Error(`${envelope.error.code}: ${envelope.error.message}`)
  }
  const detail = text.trim().slice(0, 200)
  if (!response.ok) throw new Error(`HTTP ${response.status}${detail === '' ? '' : `: ${detail}`}`)
  throw new Error(`HTTP ${response.status}: malformed JSON response`)
}

async function post<T>(url: string, body: unknown): Promise<T> {
  const response = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(TIMEOUT_MS),
  })
  return unwrap<T>(response)
}

/**
 * Build the browser-side transport.
 * @param options - Prefix (must match the host registration path).
 */
export function createInteractionTransport(options: TransportOptions = {}): InteractionTransport {
  const prefix = options.prefix ?? INTERACTION_PREFIX

  async function settle(run: () => Promise<unknown>): Promise<InteractionResult> {
    try {
      await run()
      return { ok: true }
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) }
    }
  }

  return {
    async list() {
      const response = await fetch(urlOf(prefix, INTERACTION_PATHS.list), {
        method: 'GET',
        signal: AbortSignal.timeout(TIMEOUT_MS),
      })
      const value = await unwrap<{ items?: PendingInteractionRecord[] }>(response)
      // Shape tolerance: older/degraded responses may lack items; treat that as an empty list (do not throw into the polling loop)
      return Array.isArray(value.items) ? value.items : []
    },
    answerQuestion(view, answers: InteractionAnswerItem[]) {
      return settle(() =>
        post(urlOf(prefix, INTERACTION_PATHS.answerQuestion), {
          sessionId: view.sessionId,
          questionId: view.id,
          answers,
        }),
      )
    },
    cancelQuestion(view) {
      return settle(() =>
        post(urlOf(prefix, INTERACTION_PATHS.cancelQuestion), {
          sessionId: view.sessionId,
          questionId: view.id,
        }),
      )
    },
    answerApproval(view, decision) {
      return settle(() =>
        post(urlOf(prefix, INTERACTION_PATHS.answerApproval), {
          sessionId: view.sessionId,
          approvalId: view.id,
          decision,
        }),
      )
    },
  }
}
