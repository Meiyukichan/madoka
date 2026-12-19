/**
 * Ownership check: was this `sessionId` created by the spellbook facade?
 *
 * The only proof is the session ledger; the negative cache only saves a disk read and losing it
 * does not affect correctness. An additional **in-process allowlist** covers the one amplified risk
 * of "ledger write failed": even if writing fails, pending items must not become permanently invisible.
 *
 * @module dsh-magica-agent-dsh/interactions/ownership
 */

import { getSessionRecord, getSessionStore } from '../sessions/store.ts'

/** Host face: only needs `get` (deliberately not cordis's Context—instances across packages may be incompatible). */
export interface InteractionHostFace {
  get?(name: string): unknown
}

/** Sessions known **not** to be created by spellbook (negative cache). */
const foreign = new Set<string>()

/** Sessions known to be created by spellbook (in-process allowlist, fallback when the ledger write fails). */
const known = new Set<string>()

const FOREIGN_CACHE_MAX = 1024
/** In-process allowlist limit (prevents unbounded growth in a long-running host). */
const KNOWN_MAX = 4096

function foreignKey(sessionId: string, storeDir?: string): string {
  return `${storeDir ?? ''}\u0000${sessionId}`
}

/**
 * Determine ownership: allowlist → negative cache → direct single-file ledger read.
 *
 * **Positive results are not cached** (D-054 / E-018): the ledger may be deleted/cleaned, and
 * caching would keep recognizing a session that no longer exists. Only when the facade itself
 * writes the ledger ({@link noteMagicaSession}) does it enter the allowlist—that is
 * "created by this process" and can be trusted long-term.
 *
 * @param host - Host face.
 * @param sessionId - Candidate session.
 * @param storeDir - Ledger directory override (must match the facade).
 */
export function isMagicaSession(host: InteractionHostFace, sessionId: string, storeDir?: string): boolean {
  const key = foreignKey(sessionId, storeDir)
  if (known.has(key)) return true
  if (foreign.has(key)) return false
  const record = getSessionRecord(host as never, sessionId, storeDir)
  if (record !== null) return true
  if (foreign.size >= FOREIGN_CACHE_MAX) foreign.clear()
  foreign.add(key)
  return false
}

/** Called after the facade writes the ledger (clears the negative cache, adds to the allowlist). */
export function noteMagicaSession(sessionId: string, storeDir?: string): void {
  const key = foreignKey(sessionId, storeDir)
  if (known.size >= KNOWN_MAX) known.clear()
  known.add(key)
  foreign.delete(key)
}

/** Called when ledger writing fails: this process recognizes the session even without a record on disk. */
export function noteMagicaSessionInMemory(sessionId: string, storeDir?: string): void {
  noteMagicaSession(sessionId, storeDir)
}

/** Clear both caches (for tests / diagnostics). */
export function resetMagicaSessionCache(): void {
  foreign.clear()
  known.clear()
}

/** Whether the ledger is available (diagnostic: `false` means all ownership checks fall back to "not ours"). */
export function sessionStoreAvailable(host: InteractionHostFace, storeDir?: string): boolean {
  return getSessionStore(host as never, storeDir) !== null
}
