/**
 * Toolchain resolution: prefer this package's `node_modules`, then sibling packages (fallback when the pnpm
 * workspace has not installed dependencies yet).
 *
 * @module dsh-magica-imp-sdk/scripts/deps
 */
import { existsSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
export const PKG_ROOT = resolve(here, '..')
export const REPO_ROOT = resolve(PKG_ROOT, '..')

/** Sibling packages (in priority order). */
const SIBLINGS = ['dsh-magica-imp', 'dsh-magica-spellbook', 'dsh-magica-teamwork', 'dsh-magica-castboard']

/** Find an existing relative path in this package and its siblings. */
export function findInPackages(relative) {
  const candidates = [join(PKG_ROOT, relative), ...SIBLINGS.map(s => join(REPO_ROOT, s, relative))]
  for (const candidate of candidates) if (existsSync(candidate)) return candidate
  return undefined
}

/** Resolve a required executable JS entry point (throws if not found, listing the searched locations). */
export function requireBin(relative, label) {
  const found = findInPackages(relative)
  if (found === undefined) {
    throw new Error(
      `找不到 ${label}：先在 ${PKG_ROOT} 执行 pnpm install（找过：本包 node_modules 与 ${SIBLINGS.join(' / ')}）`,
    )
  }
  return found
}

/** typescript's tsc entry point. */
export function tscBin() {
  return requireBin(join('node_modules', 'typescript', 'bin', 'tsc'), 'typescript')
}

/** esbuild's bin entry point (cross-platform; if this package lacks it, borrow a sibling's). */
export function esbuildBin() {
  return requireBin(join('node_modules', 'esbuild', 'bin', 'esbuild'), 'esbuild')
}
