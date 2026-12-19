/**
 * Ops group (M1 / M2 + capability probing).
 *
 * `probe()` is the source of this SDK's "capability gate": it loads `/version.endpoints[]` into the transport;
 * afterwards, calling an undeclared endpoint returns `unsupported` (zero requests). When a third-party
 * self-hosted service lacks an endpoint, it is identified clearly here instead of blowing up on a business path.
 */

import type { CastboardTransport } from './transport.js'
import { castboardFail, castboardOk, type CastboardResult } from './result.js'
import type { CastboardHealth, CastboardVersion } from './types.js'

/** Protocol name (server `/version.protocol`) */
export const CASTBOARD_PROTOCOL = 'dsh-teamwork/1'

export interface CastboardProbeResult {
  protocol: string
  endpoints: string[]
}

export class CastboardOpsApi {
  constructor(
    private readonly transport: CastboardTransport,
    private readonly options: { strictProtocol?: boolean } = {},
  ) {}

  /** M1 `GET /health`: health + version + clock (the server returns 503 while stopping) */
  async health(): Promise<CastboardResult<CastboardHealth>> {
    return this.transport.call<CastboardHealth>('health')
  }

  /** M2 `GET /version`: protocol and capability list */
  async version(): Promise<CastboardResult<CastboardVersion>> {
    return this.transport.call<CastboardVersion>('version')
  }

  /**
   * Capability probe: validate `protocol` and load `endpoints[]` into the transport.
   *
   * With `strictProtocol: true`, a protocol mismatch fails immediately (by default it only reports without blocking, to ease gradual rollouts).
   */
  async probe(): Promise<CastboardResult<CastboardProbeResult>> {
    const result = await this.version()
    if (!result.ok) return result
    const protocol = typeof result.data?.protocol === 'string' ? result.data.protocol : ''
    const endpoints = Array.isArray(result.data?.endpoints) ? result.data.endpoints : []
    if (protocol !== CASTBOARD_PROTOCOL) {
      const fail = castboardFail({
        status: result.status,
        code: 'incompatible_server',
        reason: `协议不匹配：期望 ${CASTBOARD_PROTOCOL}，服务端是 ${protocol === '' ? '(空)' : protocol}`,
      })
      if (this.options.strictProtocol === true) return fail
      // Non-strict mode: do not install the capability table (we cannot treat someone else's list as ours), but still report the protocol problem
      return fail
    }
    this.transport.setCapabilities(endpoints)
    return castboardOk(result.status, { protocol, endpoints })
  }
}
