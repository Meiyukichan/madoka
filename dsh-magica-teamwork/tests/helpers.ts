/** Shared test fixtures: start the server, build clients, and call HTTP directly (bypassing the SDK to verify server contracts) */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createHmac } from 'node:crypto'
import { startServer } from '../src/server/main.js'
import { TeamworkClient } from './support/legacy-client.js'

export const PASSWORD = 'correct horse battery'
export const PASSWORD2 = 'another good passphrase'

/** Signed-in client: accountToken is guaranteed to exist, so tests can skip non-null assertions */
export type AuthedClient = TeamworkClient & { readonly accountToken: string; readonly accountId: string }

export interface Harness {
  host: string
  base: string
  dir: string
  root: TeamworkClient
  /** Build a brand-new client (separate credentials, persist:false) */
  client: () => TeamworkClient
  /** Register a new account and return the client */
  register: (accountId: string, password?: string) => Promise<AuthedClient>
  /** Raw HTTP: returns { status, body, headers } */
  raw: (
    method: string,
    path: string,
    init?: { body?: unknown; token?: string; account?: string; headers?: Record<string, string>; rawBody?: string; contentType?: string },
  ) => Promise<{ status: number; body: unknown; text: string; headers: Headers }>
  close: () => Promise<void>
}

export async function bootHarness(): Promise<Harness> {
  const dir = mkdtempSync(join(tmpdir(), 'tw-test-'))
  const server = await startServer({ dataDir: dir, port: 0, log: () => {}, rateLimit: false })
  const host = `http://127.0.0.1:${server.port}`
  const base = `${host}/dsh-teamwork/v1`

  const harness: Harness = {
    host,
    base,
    dir,
    root: new TeamworkClient({ host, persist: false }),
    client: () => new TeamworkClient({ host, persist: false }),
    register: async (accountId: string, password = PASSWORD) => {
      const c = new TeamworkClient({ host, persist: false })
      await c.register({ accountId, password })
      return c as unknown as AuthedClient
    },
    raw: async (method, path, init = {}) => {
      const headers: Record<string, string> = { ...(init.headers ?? {}) }
      if (init.token) headers['dsh-teamwork-token'] = init.token
      if (init.account) headers['dsh-teamwork-account'] = init.account
      let body: string | undefined
      if (init.rawBody !== undefined) {
        body = init.rawBody
        headers['content-type'] = init.contentType ?? 'application/octet-stream'
      } else if (init.body !== undefined) {
        body = JSON.stringify(init.body)
        headers['content-type'] = 'application/json'
      }
      const res = await fetch(base + path, { method, headers, body })
      const text = await res.text()
      let parsed: unknown = undefined
      try {
        parsed = text ? JSON.parse(text) : undefined
      } catch {
        parsed = text
      }
      return { status: res.status, body: parsed, text, headers: res.headers }
    },
    close: async () => {
      await server.close()
      rmSync(dir, { recursive: true, force: true })
    },
  }
  return harness
}

/**
 * Assert a business error code.
 * Returns true on a match (for `assert.rejects`); otherwise throws with the **actual code** for easy diagnosis.
 */
export function isCode(code: string) {
  return (err: unknown): boolean => {
    const actual = (err as { code?: string }).code
    if (actual !== code) {
      throw new Error(`期望错误码 ${code}，实际 ${actual ?? '(无)'}：${(err as Error).message}`)
    }
    return true
  }
}

/** Sign a JWT on the spot with accountToken (for direct HTTP tests) */
export function signToken(accountToken: string, accountId: string, overrides: { exp?: number; iat?: number } = {}): string {
  const now = Date.now()
  const head = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString('base64url')
  const payload = Buffer.from(
    JSON.stringify({ a: accountId, iat: overrides.iat ?? now, exp: overrides.exp ?? now + 60_000 }),
  ).toString('base64url')
  const sig = createHmac('sha256', accountToken).update(`${head}.${payload}`).digest('base64url')
  return `${head}.${payload}.${sig}`
}
