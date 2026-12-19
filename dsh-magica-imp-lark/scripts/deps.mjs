/**
 * Toolchain resolution: prefer this package's `node_modules`, then sibling packages (fallback when pnpm workspace deps are not installed yet).
 *
 * @module dsh-magica-imp/scripts/deps
 */
import { existsSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
export const PKG_ROOT = resolve(here, '..')
export const REPO_ROOT = resolve(PKG_ROOT, '..')

/** Sibling packages (in priority order). */
const SIBLINGS = ['dsh-magica-spellbook', 'dsh-magica-teamwork', 'dsh-magica-castboard']

/** Find an existing relative path in this package or a sibling package. */
export function findInPackages(relative) {
  const candidates = [join(PKG_ROOT, relative), ...SIBLINGS.map(s => join(REPO_ROOT, s, relative))]
  for (const candidate of candidates) if (existsSync(candidate)) return candidate
  return undefined
}

/** Resolve a required executable JS entry (throw if missing, listing the locations tried). */
export function requireBin(relative, label) {
  const found = findInPackages(relative)
  if (found === undefined) {
    throw new Error(
      `找不到 ${label}：先在 ${PKG_ROOT} 执行 pnpm install（找过：本包 node_modules 与 ${SIBLINGS.join(' / ')}）`,
    )
  }
  return found
}

/** esbuild bin entry (cross-platform). */
export function esbuildBin() {
  return requireBin(join('node_modules', 'esbuild', 'bin', 'esbuild'), 'esbuild')
}

/** typescript tsc entry. */
export function tscBin() {
  return requireBin(join('node_modules', 'typescript', 'bin', 'tsc'), 'typescript')
}
