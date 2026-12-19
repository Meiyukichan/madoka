/**
 * Auth result cache (api-design / server-design §4.6).
 *
 * - key = `sha256(token)` (never use the raw token as a map key; avoids leaking it in a heap dump)
 * - Hit condition: not past cachedUntil, not past the token's own exp, matching accountId
 * - Max 4096 entries; evict the oldest by insertion order (approximate LRU)
 * - Any write that affects auth (password change / role change / disable) should call `clear()`
 */
import { createHash } from 'node:crypto'
import type { CurrentUser } from './guard.js'

interface Entry {
  accountId: string
  user: CurrentUser
  exp: number
  cachedUntil: number
}

const MAX_ENTRIES = 4096

function fingerprint(token: string): string {
  return createHash('sha256').update(token, 'utf8').digest('hex')
}

export class AuthCache {
  private readonly map = new Map<string, Entry>()
  private hits = 0
  private misses = 0

  constructor(private readonly ttlMs: number) {}

  get enabled(): boolean {
    return this.ttlMs > 0
  }

  get(token: string, accountId: string, now = Date.now()): CurrentUser | undefined {
    if (!this.enabled) return undefined
    const key = fingerprint(token)
    const e = this.map.get(key)
    if (!e || e.accountId !== accountId || e.exp <= now || e.cachedUntil <= now) {
      this.misses++
      return undefined
    }
    this.hits++
    // Move to the end on hit (approximate LRU)
    this.map.delete(key)
    this.map.set(key, e)
    return e.user
  }

  set(token: string, user: CurrentUser, exp: number, now = Date.now()): void {
    if (!this.enabled) return
    const key = fingerprint(token)
    this.map.delete(key)
    this.map.set(key, {
      accountId: user.accountId,
      user,
      exp,
      cachedUntil: Math.min(exp, now + this.ttlMs),
    })
    while (this.map.size > MAX_ENTRIES) {
      const oldest = this.map.keys().next()
      if (oldest.done) break
      this.map.delete(oldest.value)
    }
  }

  /** Invalidate a single token (logout) */
  invalidateToken(token: string): void {
    this.map.delete(fingerprint(token))
  }

  /** Account-level invalidation: remove all cache entries for this account */
  invalidateAccount(accountId: string): number {
    let n = 0
    for (const [k, e] of this.map) {
      if (e.accountId === accountId) {
        this.map.delete(k)
        n++
      }
    }
    return n
  }

  clear(): void {
    this.map.clear()
  }

  stats(): { size: number; hits: number; misses: number; ttlMs: number } {
    return { size: this.map.size, hits: this.hits, misses: this.misses, ttlMs: this.ttlMs }
  }
}
