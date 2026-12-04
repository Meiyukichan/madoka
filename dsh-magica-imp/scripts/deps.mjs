/**
 * 工具链解析：优先本包 `node_modules`，其次兄弟包（pnpm workspace 尚未安装依赖时的兜底）。
 *
 * @module dsh-magica-imp-sdk/scripts/deps
 */
import { existsSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
export const PKG_ROOT = resolve(here, '..')
export const REPO_ROOT = resolve(PKG_ROOT, '..')

/** 兄弟包（按优先级）。 */
const SIBLINGS = ['dsh-magica-imp', 'dsh-magica-spellbook', 'dsh-magica-teamwork', 'dsh-magica-castboard']

/** 在本包与兄弟包中查找一个存在的相对路径。 */
export function findInPackages(relative) {
  const candidates = [join(PKG_ROOT, relative), ...SIBLINGS.map(s => join(REPO_ROOT, s, relative))]
  for (const candidate of candidates) if (existsSync(candidate)) return candidate
  return undefined
}

/** 解析一个必需的可执行 JS 入口（找不到就抛，错误里列出找过的位置）。 */
export function requireBin(relative, label) {
  const found = findInPackages(relative)
  if (found === undefined) {
    throw new Error(
      `找不到 ${label}：先在 ${PKG_ROOT} 执行 pnpm install（找过：本包 node_modules 与 ${SIBLINGS.join(' / ')}）`,
    )
  }
  return found
}

/** typescript 的 tsc 入口。 */
export function tscBin() {
  return requireBin(join('node_modules', 'typescript', 'bin', 'tsc'), 'typescript')
}

/** esbuild 的 bin 入口（跨平台；本包没装就借兄弟包的）。 */
export function esbuildBin() {
  return requireBin(join('node_modules', 'esbuild', 'bin', 'esbuild'), 'esbuild')
}
