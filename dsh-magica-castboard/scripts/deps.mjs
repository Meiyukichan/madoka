/**
 * Toolchain resolution: prefer this package's `node_modules`, then sibling packages
 * (a fallback for when the pnpm workspace has not installed dependencies yet).
 *
 * Why: this repo is a pnpm workspace, but the dev machine's restricted sandbox cannot use
 * pnpm's global store lock and `pnpm install` hits EPERM. So build/type-check scripts look for
 * esbuild / typescript / react / playwright in sibling packages when dependencies are missing.
 * Once dependencies are installed, this package wins and behavior is unchanged.
 *
 * @module dsh-magica-castboard/scripts/deps
 */
import { existsSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
export const PKG_ROOT = resolve(here, '..')
export const REPO_ROOT = resolve(PKG_ROOT, '..')

/** Sibling packages (in priority order). */
const SIBLINGS = ['dsh-magica-spellbook', 'dsh-magica-rune', 'dsh-magica-teamwork']

/** Find an existing relative path in this package and its siblings. */
export function findInPackages(relative) {
  const candidates = [join(PKG_ROOT, relative), ...SIBLINGS.map(s => join(REPO_ROOT, s, relative))]
  for (const candidate of candidates) if (existsSync(candidate)) return candidate
  return undefined
}

/** Resolve a required executable JS entry (throws with the searched locations if missing). */
export function requireBin(relative, label) {
  const found = findInPackages(relative)
  if (found === undefined) {
    throw new Error(
      `找不到 ${label}：先在 ${PKG_ROOT} 执行 pnpm install（找过：本包 node_modules 与 ${SIBLINGS.join(' / ')}）`,
    )
  }
  return found
}

/** esbuild's bin entry (cross-platform). */
export function esbuildBin() {
  return requireBin(join('node_modules', 'esbuild', 'bin', 'esbuild'), 'esbuild')
}

/** typescript's tsc entry. */
export function tscBin() {
  return requireBin(join('node_modules', 'typescript', 'bin', 'tsc'), 'typescript')
}

/** react package dir (not needed as a build external, but type checking and the e2e harness need it). */
export function reactDir() {
  return dirname(requireBin(join('node_modules', 'react', 'package.json'), 'react'))
}

/** playwright package dir. */
export function playwrightDir() {
  return dirname(requireBin(join('node_modules', 'playwright', 'package.json'), 'playwright'))
}
