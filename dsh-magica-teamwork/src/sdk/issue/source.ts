/**
 * issue.source (C13–C16): event source dictionary.
 *
 * - The external parameter name follows raw's `code` (fuzzy lookup); the protocol query name is `q`;
 * - `register` upserts by `code` (duplicates within a batch are deduplicated by the server, keeping the last one).
 */

import type { CastboardTransport } from '../transport.js'
import { castboardOk, type CastboardResult } from '../result.js'
import type { CastboardSource, CastboardSourceInput } from '../types.js'
import { pick, toPositiveIntId, toSourceCode } from '../wire.js'

const SOURCE_KEYS = ['code', 'description', 'pluginName'] as const

export class CastboardSourceApi {
  constructor(private readonly transport: CastboardTransport) {}

  /** C13 `GET /issue-sources?q=`: query the dictionary (`code` omitted = all; the server matches code/description fuzzily) */
  async list(code?: string): Promise<CastboardResult<CastboardSource[]>> {
    const result = await this.transport.call<CastboardSource[] | null>('issueSourceList', {}, {
      query: code === undefined || code.trim() === '' ? {} : { q: code.trim() },
    })
    if (!result.ok) return result
    return castboardOk(result.status, Array.isArray(result.data) ? result.data : [])
  }

  /** C14 `POST /issue-sources/batch`: batch register / update (returns the number written) */
  async register(batch: readonly CastboardSourceInput[]): Promise<CastboardResult<{ count: number }>> {
    if (batch.length === 0) return castboardOk(200, { count: 0 })
    const body: Record<string, unknown>[] = []
    for (const [index, item] of batch.entries()) {
      const checked = toSourceCode(item.code)
      if (!checked.ok) {
        return {
          ok: false,
          status: 400,
          code: 'invalid_source_code',
          reason: `${checked.fail.reason}（第 ${index} 条）`,
          field: 'code',
        }
      }
      body.push(pick(item as unknown as Record<string, unknown>, SOURCE_KEYS))
    }
    const result = await this.transport.call<{ count?: number }>('issueSourceRegister', {}, { body })
    if (!result.ok) return result
    return castboardOk(result.status, { count: typeof result.data?.count === 'number' ? result.data.count : 0 })
  }

  /** C15 `PUT /issue-sources/{id}`: update description / plugin name (administrator; `code` cannot change) */
  async update(
    id: number | string,
    patch: { description?: string | null; pluginName?: string | null },
  ): Promise<CastboardResult<CastboardSource>> {
    const checked = toPositiveIntId(id, 'id', 'invalid_request', '来源主键', '')
    if (!checked.ok) return checked.fail
    const body = pick(patch as Record<string, unknown>, ['description', 'pluginName'])
    return this.transport.call<CastboardSource>('issueSourceUpdate', { id: checked.value }, { body })
  }

  /** C16 `DELETE /issue-sources/{id}`: delete a source (administrator; the `source` string on existing issues is unaffected) */
  async remove(id: number | string): Promise<CastboardResult<void>> {
    const checked = toPositiveIntId(id, 'id', 'invalid_request', '来源主键', '')
    if (!checked.ok) return checked.fail
    const result = await this.transport.call<void>('issueSourceDelete', { id: checked.value })
    if (!result.ok && result.status === 404) return { ...result, code: 'source_not_found' }
    return result
  }
}
