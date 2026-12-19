/**
 * The single resolver for the dsh home directory.
 *
 * Why centralize: `process.env['DSH_HOME']` used to be scattered across logger / crypto,
 * each with its own fallback—one degraded to the relative path `'.'`, effectively writing
 * secrets/logs into the **current working directory**. Now unified:
 * `$DSH_HOME` → `os.homedir()/.dsh`, **never returning a relative path**.
 *
 * The more accurate source inside the host is Cordis's `dshHomePath` service
 * (session facade / interaction layer prefer it); this module only handles resolution
 * when there is no ctx (pure utility layer, tests, CLI).
 *
 * @module dsh-magica-agent-dsh/core/home
 */

import { homedir } from 'node:os'
import { join } from 'node:path'

/** User home; throws a readable error if `os.homedir()` is unavailable, **never** falling back to a relative path. */
export function userHome(): string {
  try {
    const home = homedir()
    if (typeof home === 'string' && home !== '') return home
  } catch {
    // fall through and throw below
  }
  throw new Error(
    'cannot resolve the user home directory (os.homedir() failed); set DSH_HOME explicitly',
  )
}

/**
 * dsh home: `$DSH_HOME` (trimmed) → `os.homedir()/.dsh`.
 *
 * `env` can be passed explicitly: tests **must not** modify `process.env`
 * (test files in the same process run in parallel; changing global env pollutes
 * other tests—this repo was bitten once, writing logs into the real `~/.dsh`).
 *
 * @param env - Environment mapping, defaults to `process.env`.
 */
export function resolveDshHome(env: Record<string, string | undefined> = process.env): string {
  const configured = env['DSH_HOME']
  if (typeof configured === 'string' && configured.trim() !== '') return configured.trim()
  return join(userHome(), '.dsh')
}

/**
 * `$DSH_HOME/<segments…>`。
 * @param segments - Segments relative to the dsh home; omitted means the home itself.
 */
export function dshHomePath(...segments: string[]): string {
  const home = resolveDshHome()
  return segments.length === 0 ? home : join(home, ...segments)
}
