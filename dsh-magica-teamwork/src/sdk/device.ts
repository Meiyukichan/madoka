/**
 * Device group (B11 / B12): full sync + online devices.
 *
 * Two semantic traps (the old implementation hit them; keep these comments):
 *  1. `sync()` is a **full sync**: first mark all devices of that account `inactive`, then upsert this batch.
 *     **Passing an empty array = taking every device of that user offline**.
 *  2. Duplicate `(host, port)` within a batch hits the unique key (server 500); this layer does not deduplicate
 *     (the caller must guarantee it).
 *
 * `list()` returns only `active` devices (for dispatching work); use `teamwork.device.mine()` for the full
 * set including history.
 */

import type { CastboardTransport } from './transport.js'
import { castboardOk, type CastboardResult } from './result.js'
import { type CastboardDevice, type CastboardDeviceInput } from './types.js'
import { toAccount } from './wire.js'

export class CastboardDeviceApi {
  constructor(private readonly transport: CastboardTransport) {}

  /**
   * B11 `POST /devices/batch`: full sync of my devices.
   *
   * ⚠️ Passing an empty array means "this machine of mine is offline" — all devices of that account get marked `inactive`.
   */
  async sync(devices: readonly CastboardDeviceInput[]): Promise<CastboardResult<{ synced: number; deactivated: number }>> {
    const batch: Record<string, unknown>[] = []
    for (const [index, device] of devices.entries()) {
      if (typeof device.host !== 'string' || device.host.trim() === '') {
        return {
          ok: false,
          status: 400,
          code: 'invalid_body',
          reason: `devices[${index}].host 必填`,
          field: 'host',
        }
      }
      const port = device.port ?? 0
      if (typeof port !== 'number' || !Number.isInteger(port) || port < 0 || port > 65535) {
        return {
          ok: false,
          status: 400,
          code: 'invalid_body',
          reason: `devices[${index}].port 必须是 0..65535 的整数`,
          field: 'port',
        }
      }
      batch.push({
        host: device.host,
        port,
        ...(device.os === undefined ? {} : { os: device.os }),
      })
    }
    const result = await this.transport.call<{ synced?: number; deactivated?: number }>('deviceSync', {}, {
      body: { devices: batch },
    })
    if (!result.ok) return result
    return castboardOk(result.status, {
      synced: typeof result.data?.synced === 'number' ? result.data.synced : 0,
      deactivated: typeof result.data?.deactivated === 'number' ? result.data.deactivated : 0,
    })
  }

  /** B12 `GET /devices?accountId=`: online devices (only `active`; omitted = query yourself) */
  async list(accountId?: string): Promise<CastboardResult<CastboardDevice[]>> {
    let query: Record<string, string> = {}
    if (accountId !== undefined) {
      const account = toAccount(accountId, 'accountId', '查他人设备时必须给合法账号')
      if (!account.ok) return account.fail
      query = { accountId: account.value }
    }
    const result = await this.transport.call<CastboardDevice[] | null>('deviceList', {}, { query })
    if (!result.ok) return result
    const items = Array.isArray(result.data) ? result.data : []
    return castboardOk(
      result.status,
      items.filter((item) => item.status === 'active'),
    )
  }
}
