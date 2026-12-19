/**
 * Passwords and account secrets:
 *  - Transport: passwords in request bodies are always **base64(UTF-8)** (api-design §0.3)
 *  - Storage: `account_token = SHA256(utf8(accountId + ":" + plaintext))`, lowercase hex, 64 chars
 *
 * Note: the hash only covers [the decoded plaintext]; encoding only affects transport.
 */
import { createHash, timingSafeEqual } from 'node:crypto'

const MIN_LEN = 8
const MAX_LEN = 128
const MAX_ENCODED = 512

/** Common weak passwords (reject on match; no complexity enforcement) */
const WEAK = new Set([
  'password', 'passw0rd', '123456789012', 'qwertyuiop12', 'abcdefghijkl',
  'password1234', 'administrator', 'dsh-teamwork', 'letmein12345',
])

export interface DecodeResult {
  ok: boolean
  /** Decoded plaintext (valid when ok) */
  plain?: string
  reason?: 'not_base64' | 'not_utf8' | 'too_long_encoded'
}

/** Lenient base64 decoding: accepts standard / URL-safe / omitted padding */
export function decodePasswordField(value: unknown): DecodeResult {
  if (typeof value !== 'string' || value.length === 0) return { ok: false, reason: 'not_base64' }
  if (value.length > MAX_ENCODED) return { ok: false, reason: 'too_long_encoded' }

  let normalized = value.replace(/-/g, '+').replace(/_/g, '/').replace(/\s+/g, '')
  const pad = normalized.length % 4
  if (pad === 2) normalized += '=='
  else if (pad === 3) normalized += '='
  else if (pad === 1) return { ok: false, reason: 'not_base64' }
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(normalized)) return { ok: false, reason: 'not_base64' }

  const buf = Buffer.from(normalized, 'base64')
  // Node's base64 decoder is lenient; re-encoding and comparing catches invalid input
  if (buf.toString('base64').replace(/=+$/, '') !== normalized.replace(/=+$/, '')) {
    return { ok: false, reason: 'not_base64' }
  }
  let plain: string
  try {
    plain = new TextDecoder('utf-8', { fatal: true }).decode(buf)
  } catch {
    return { ok: false, reason: 'not_utf8' }
  }
  return { ok: true, plain }
}

export type PasswordProblem = 'too_short' | 'too_long' | 'edge_whitespace' | 'weak' | 'empty'

export function checkPasswordPolicy(plain: string): PasswordProblem | null {
  if (plain.length === 0) return 'empty'
  if (plain.length < MIN_LEN) return 'too_short'
  if (plain.length > MAX_LEN) return 'too_long'
  if (plain.trim() !== plain) return 'edge_whitespace'
  if (WEAK.has(plain.toLowerCase())) return 'weak'
  return null
}

export function describePasswordProblem(p: PasswordProblem): string {
  switch (p) {
    case 'too_short': return `至少 ${MIN_LEN} 个字符`
    case 'too_long': return `最多 ${MAX_LEN} 个字符`
    case 'edge_whitespace': return '首尾不能有空白'
    case 'weak': return '过于常见'
    case 'empty': return '不能为空'
  }
}

/** `account_token = SHA256(utf8(accountId + ":" + plaintext))`, lowercase hex */
export function deriveAccountToken(accountId: string, plain: string): string {
  return createHash('sha256').update(`${accountId}:${plain}`, 'utf8').digest('hex')
}

/** Constant-time comparison of two hex strings */
export function timingSafeHexEqual(a: string, b: string): boolean {
  if (a.length !== b.length || a.length === 0) return false
  const ba = Buffer.from(a, 'utf8')
  const bb = Buffer.from(b, 'utf8')
  if (ba.length !== bb.length) return false
  return timingSafeEqual(ba, bb)
}

/** Even when the account is absent, perform an equivalent computation to avoid a timing oracle */
export const DUMMY_TOKEN = createHash('sha256').update('dummy:account', 'utf8').digest('hex')

export const ACCOUNT_ID_RE = /^[A-Za-z0-9@_-]{3,64}$/

export function checkAccountId(accountId: unknown): string | null {
  if (typeof accountId !== 'string' || accountId.length === 0) return '不能为空'
  if (!ACCOUNT_ID_RE.test(accountId)) return '只能包含字母、数字、@、_、-，长度 3..64'
  if (accountId.includes(':')) return '不能包含冒号'
  return null
}
