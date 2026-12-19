/**
 * The single resolver for the dsh home directory.
 *
 * Why centralize: `process.env['DSH_HOME']` used to be read in several places across logger / crypto, each with
 * its own fallback — one of them degraded to the relative path `'.'`, writing keys/logs into the **current working
 * directory**. It is now unified as `$DSH_HOME` → `os.homedir()/.dsh`, and **never returns a relative path**.
 *
 * The more accurate source inside the host is Cordis's `dshHomePath` service (session facades and the interaction
 * layer prefer it); this module only resolves "no ctx" cases (plain utilities, tests, CLI).
 *
 * @module dsh-magica-spellbook/core/home
 */

import { homedir } from 'node:os'
import { join } from 'node:path'

/** User home; throws a readable error when `os.homedir()` is unavailable, and **never** falls back to a relative path. */
export function userHome(): string {
  try {
    const home = homedir()
    if (typeof home === 'string' && home !== '') return home
  } catch {
    // Fall through to throw below
  }
  throw new Error(
    'cannot resolve the user home directory (os.homedir() failed); set DSH_HOME explicitly',
  )
}

/**
 * dsh home: `$DSH_HOME` (trimmed) → `os.homedir()/.dsh`.
 *
 * `env` can be passed explicitly: tests **must not** mutate `process.env` (test files in the same process run in
 * parallel, and changing global env pollutes other tests — this repo once wrote logs into the real `~/.dsh`).
 *
 * @param env - Environment map; defaults to `process.env`.
 */
export function resolveDshHome(env: Record<string, string | undefined> = process.env): string {
  const configured = env['DSH_HOME']
  if (typeof configured === 'string' && configured.trim() !== '') return configured.trim()
  return join(userHome(), '.dsh')
}

/**
 * `$DSH_HOME/<segments…>`.
 * @param segments - Segments relative to dsh home; omit for the home directory itself.
 */
export function dshHomePath(...segments: string[]): string {
  const home = resolveDshHome()
  return segments.length === 0 ? home : join(home, ...segments)
}
