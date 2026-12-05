/**
 * castboard 交互端点的 HTTP 客户端。
 *
 * 只读 HTTP：不 import magica 实现（模块级 bridges 在多副本下读不到）。
 * base URL 由调用方给（`interactionBaseUrl`）；拿不到就不轮询，显式 warn。
 *
 * @module dsh-magica-castboard/host/imp/interactions/client
 */
import type { InteractionClient, InteractionRecord } from './bridge.ts'

export interface InteractionClientOptions {
  /** 例如 `http://127.0.0.1:3080`。 */
  readonly baseUrl: string
  /** 单次请求超时；缺省 4s。 */
  readonly timeoutMs?: number
  readonly fetchImpl?: typeof fetch
}

const DEFAULT_TIMEOUT_MS = 4_000

export function createHttpInteractionClient(options: InteractionClientOptions): InteractionClient {
  const base = options.baseUrl.replace(/\/+$/, '')
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS
  const doFetch = options.fetchImpl ?? fetch

  const call = async (path: string, body?: unknown): Promise<unknown> => {
    const response = await doFetch(`${base}${path}`, {
      method: body === undefined ? 'GET' : 'POST',
      ...(body === undefined ? {} : { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }),
      signal: AbortSignal.timeout(timeoutMs),
    })
    if (!response.ok) throw new Error(`${path} → HTTP ${String(response.status)}`)
    return await response.json()
  }

  return {
    async list() {
      const payload = await call('/magica/interactions') as { interactions?: unknown }
      const items = Array.isArray(payload.interactions) ? payload.interactions : []
      return items.filter(isRecord)
    },
    async answerApproval(id, approved, note) {
      await call('/magica/interactions/approval/answer', { id, approved, ...(note === undefined ? {} : { note }) })
    },
    async answerQuestion(id, answer, selected) {
      await call('/magica/interactions/question/answer', {
        id,
        ...(answer === undefined ? {} : { answer }),
        ...(selected === undefined ? {} : { selected }),
      })
    },
    async cancelQuestion(id) {
      await call('/magica/interactions/question/cancel', { id })
    },
  }
}

function isRecord(value: unknown): value is InteractionRecord {
  if (typeof value !== 'object' || value === null) return false
  const raw = value as Record<string, unknown>
  if (typeof raw['id'] !== 'string' || typeof raw['sessionId'] !== 'string') return false
  if (raw['kind'] !== 'question' && raw['kind'] !== 'approval') return false
  return typeof raw['since'] === 'number'
}
