/**
 * Loopback checks: this service's security model is "run locally only", so bind addresses
 * must be loopback.
 *
 * Two distinct concepts; do not mix them:
 *  - `isLoopbackHost(host)`: validates `--host` at startup (may be a hostname or an IP literal)
 *  - `isLoopbackAddress(ip)`: checks the requester's source IP (may carry a `::ffff:` prefix)
 */

/** `--host` allowed values: 127.0.0.0/8, ::1, localhost */
export function isLoopbackHost(host: string): boolean {
  const h = host.trim().toLowerCase()
  if (h === '') return false
  if (h === 'localhost') return true
  // IPv6 loopback (brackets allowed)
  if (h === '::1' || h === '[::1]') return true
  // IPv4 127.0.0.0/8
  const v4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(h)
  if (!v4) return false
  const octets = v4.slice(1).map((x) => Number(x))
  if (octets.some((n) => n < 0 || n > 255)) return false
  return octets[0] === 127
}

/** Whether the request source IP is loopback */
export function isLoopbackAddress(ip: string): boolean {
  const v = ip.trim().toLowerCase()
  if (v === '::1' || v === '127.0.0.1') return true
  // In dual-stack mode IPv4 is mapped to ::ffff:127.0.0.1
  if (v.startsWith('::ffff:')) return isLoopbackAddress(v.slice('::ffff:'.length))
  return v.startsWith('127.')
}
