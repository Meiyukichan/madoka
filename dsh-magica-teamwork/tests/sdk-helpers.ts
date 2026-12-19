/**
 * Shared scaffolding for real-server tests: start a real server + create N signed-in clients.
 *
 * Kept separate from `helpers.ts` (legacy CastboardClient only): this file depends only on the **new SDK**.
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { startServer } from '../src/server/main.js'
import { createCastboardClient, type CastboardClient } from '../src/sdk/index.js'

export const PASSWORD = 'correct horse battery'

/** Start the server and return its base URL */
export async function bootServer(): Promise<{
  server: Awaited<ReturnType<typeof startServer>>
  baseUrl: string
  cleanup: () => Promise<void>
}> {
  const dataDir = mkdtempSync(join(tmpdir(), 'dsh-teamwork-sdk-'))
  const server = await startServer({ dataDir, port: 0, log: () => {}, rateLimit: false })
  return {
    server,
    baseUrl: `http://127.0.0.1:${server.port}/dsh-teamwork/v1`,
    cleanup: async () => {
      await server.close()
      rmSync(dataDir, { recursive: true, force: true })
    },
  }
}

/** Build a persisting client (each client gets its own temp credential dir so they do not overwrite each other) */
export function makeClient(baseUrl: string, extra: Parameters<typeof createCastboardClient>[0] = {}): CastboardClient {
  return createCastboardClient({
    baseUrl,
    home: mkdtempSync(join(tmpdir(), 'dsh-teamwork-sdk-client-')),
    ...extra,
  })
}

/** Register and return a signed-in client (the first account is automatically administrator) */
export async function registeredClient(baseUrl: string, accountId: string): Promise<CastboardClient> {
  const client = makeClient(baseUrl)
  const registered = await client.auth.register({ accountId, password: PASSWORD, displayName: accountId })
  if (!registered.ok) throw new Error(`注册失败：${registered.code}: ${registered.reason}`)
  return client
}
