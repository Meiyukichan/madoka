/**
 * Rate limiting: in-memory sliding window (fixed window count), per IP and per account.
 *
 * Resetting on restart is an accepted trade-off (single-instance, local advisory service).
 */
export interface RateLimitRule {
  /** Allowed count per window */
  limit: number
  /** Window length (ms) */
  windowMs: number
}

export interface RateLimitHit {
  limited: boolean
  retryAfterSeconds: number
}

interface Bucket {
  count: number
  resetAt: number
}

export class RateLimiter {
  private readonly buckets = new Map<string, Bucket>()
  private lastSweep = 0

  /** @param rules each key prefix maps to a set of rules (e.g. ip: 10/min, account: 5/min + 30/h) */
  constructor(private readonly rules: Record<string, RateLimitRule[]>) {}

  hit(prefix: string, id: string, now = Date.now()): RateLimitHit {
    this.sweep(now)
    const rules = this.rules[prefix]
    if (!rules || rules.length === 0) return { limited: false, retryAfterSeconds: 0 }

    let worst = 0
    for (const [i, rule] of rules.entries()) {
      const key = `${prefix}:${i}:${id}`
      let b = this.buckets.get(key)
      if (!b || b.resetAt <= now) {
        b = { count: 0, resetAt: now + rule.windowMs }
        this.buckets.set(key, b)
      }
      b.count++
      if (b.count > rule.limit) {
        const wait = Math.max(1, Math.ceil((b.resetAt - now) / 1000))
        worst = Math.max(worst, wait)
      }
    }
    return worst > 0 ? { limited: true, retryAfterSeconds: worst } : { limited: false, retryAfterSeconds: 0 }
  }

  /** Sweep expired buckets every 60s to avoid unbounded memory growth */
  private sweep(now: number): void {
    if (now - this.lastSweep < 60_000) return
    this.lastSweep = now
    for (const [k, b] of this.buckets) if (b.resetAt <= now) this.buckets.delete(k)
  }

  get size(): number {
    return this.buckets.size
  }
}
