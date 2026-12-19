/**
 * Parsing and formatting for the `domain` config: locally use `127.0.0.1:3939`, in production
 * use `xxx.com` (without a port).
 *
 * Conventions:
 * - explicit `http://` / `https://` are preserved as-is;
 * - loopback addresses default to `http`, other hosts default to `https`;
 * - a production domain without a port means 443; do not add `:443`.
 *
 * @module dsh-teamwork/shared/domain
 */

export interface DomainParts {
  /** Raw value (trimmed). */
  raw: string
  host: string
  /** Explicit port; null when a production domain omits it. */
  port: number | null
  scheme: 'http' | 'https'
}

function isLoopbackHost(host: string): boolean {
  const h = host.replace(/^\[|\]$/g, '').toLowerCase()
  return h === 'localhost' || h === '::1' || h === '127.0.0.1' || h.startsWith('127.')
}

/** Parse `domain`; invalid input returns null and the caller decides the fallback. */
export function parseDomain(raw: string): DomainParts | null {
  const text = raw.trim().replace(/\/+$/, '')
  if (text === '') return null

  if (/^https?:\/\//i.test(text)) {
    try {
      const url = new URL(text)
      const scheme = url.protocol === 'https:' ? 'https' : 'http'
      const port = url.port === '' ? null : Number(url.port)
      if (port !== null && (!Number.isInteger(port) || port < 1 || port > 65535)) return null
      return { raw: text, host: url.hostname, port, scheme }
    } catch {
      return null
    }
  }

  // No scheme: accept only an authority (host / host:port / [::1]:port).
  const authority = text.split('/')[0] ?? ''
  if (authority === '') return null
  let host = authority
  let portText: string | null = null
  if (authority.startsWith('[')) {
    const end = authority.indexOf(']')
    if (end < 0) return null
    host = authority.slice(0, end + 1)
    const rest = authority.slice(end + 1)
    if (rest !== '') {
      if (!rest.startsWith(':')) return null
      portText = rest.slice(1)
    }
  } else {
    const colon = authority.lastIndexOf(':')
    if (colon >= 0) {
      host = authority.slice(0, colon)
      portText = authority.slice(colon + 1)
    }
  }
  if (host === '') return null
  const scheme: 'http' | 'https' = isLoopbackHost(host) ? 'http' : 'https'
  const port = portText === null ? null : Number(portText)
  if (port !== null && (!Number.isInteger(port) || port < 1 || port > 65535)) return null
  return { raw: text, host, port, scheme }
}

/** Format back to config: keep the port locally, omit 80/443 in production. */
export function formatDomain(host: string, port: number | null): string {
  const bracketed = host.includes(':') && !host.startsWith('[') ? `[${host}]` : host
  if (port === null || port === 80 || port === 443) return bracketed
  return `${bracketed}:${port}`
}
