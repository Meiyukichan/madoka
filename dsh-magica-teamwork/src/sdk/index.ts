/**
 * New SDK facade (`dsh-teamwork/1` protocol surface + castboard compatibility surface).
 *
 * Layers:
 *  - `result` / `types` / `wire`: envelopes, wire types, translation and validation (pure functions)
 *  - `endpoints`: the 50-endpoint protocol table (single source of truth)
 *  - `net` / `log`: outbound handle and logging seam (**both use the published `@meiyukichan/dsh-magica-spellbook`**)
 *  - `auth` / `auth-api`: long-term credential + `/auth/token` header exchange + account endpoints
 *  - `transport`: one request pipeline
 *  - atomic groups: `project` / `device` / `file` / `issue/*` / `teamwork/*` / `ops` / `admin`
 *  - composite layer: `sdk.ts` (24 semantic methods + E1)
 *  - main entry: `client.ts` (`CastboardClient`)
 *
 * Docs: `docs/design/castboard-sdk-design.zh.md`
 */

import { CastboardClient, type CastboardClientOptions } from './client.js'

export * from './result.js'
export * from './types.js'
export * from './endpoints.js'
export * from './log.js'
export * from './wire.js'
export * from './env.js'
export * from './local-service.js'
export * from './net.js'
export * from './auth.js'
export * from './auth-api.js'
export * from './transport.js'
export * from './project.js'
export * from './device.js'
export * from './file.js'
export * from './issue/index.js'
export * from './teamwork/index.js'
export * from './ops.js'
export * from './admin.js'
export * from './sdk.js'
export * from './client.js'

/**
 * Single factory: **synchronous, no I/O** (reads env / `config.json` at most once).
 *
 * `baseUrl` defaults are resolved as `explicit > DSH_TEAMWORK_URL > DSH_TEAMWORK_HOST/PORT > <dataDir>/config.json > 127.0.0.1:3939`;
 * an invalid address does not throw and every method returns the same `invalid_host` envelope.
 */
export function createCastboardClient(options: CastboardClientOptions = {}): CastboardClient {
  return new CastboardClient(options)
}
