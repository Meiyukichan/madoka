import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { describe, it } from 'node:test'

/**
 * dsh version compatibility guard: **the peer range declared by this package must cover the actually installed dsh version**.
 *
 * Why it is needed: the interaction/session types now reference the real `@deepseek-ai/*` types directly; once dsh is
 * upgraded beyond the peer upper bound (or the installed version is below the lower bound), types still compile, but
 * profile composition disables the plugin row by peer semantics. This test fails loudly on "upgraded dsh, forgot peer".
 */

const require = createRequire(import.meta.url)
const manifest = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8')) as {
  peerDependencies: Record<string, string>
}

/** Minimal semver: supports only the two forms used in this repo, `>=x.y.z-<pre> <a.b.c-0` and `^x.y.z`. */
function parse(version: string): { parts: number[]; pre: string } {
  const [core, pre = ''] = version.split('-')
  const parts = (core ?? '').split('.').map((part) => Number(part))
  return { parts: [parts[0] ?? 0, parts[1] ?? 0, parts[2] ?? 0], pre }
}

function compare(a: string, b: string): number {
  const left = parse(a)
  const right = parse(b)
  for (let index = 0; index < 3; index += 1) {
    const delta = (left.parts[index] ?? 0) - (right.parts[index] ?? 0)
    if (delta !== 0) return delta
  }
  // Same version: no prerelease > has prerelease; if both have one, compare as strings (enough for this repo)
  if (left.pre === right.pre) return 0
  if (left.pre === '') return 1
  if (right.pre === '') return -1
  return left.pre < right.pre ? -1 : 1
}

function satisfiesOne(version: string, range: string): boolean {
  // `>=A <B`
  const bounded = /^>=\s*(\S+)\s+<\s*(\S+)$/.exec(range.trim())
  if (bounded !== null) {
    const [, min, max] = bounded
    return compare(version, min ?? '0.0.0') >= 0 && compare(version, max ?? '0.0.0') < 0
  }
  // `^A` (only for ordinary versions like cordis)
  const caret = /^\^(\S+)$/.exec(range.trim())
  if (caret !== null) {
    const base = caret[1] ?? '0.0.0'
    const { parts } = parse(base)
    const max = `${parts[0] ?? 0}.${(parts[1] ?? 0) + 1}.0-0`
    return compare(version, base) >= 0 && compare(version, max) < 0
  }
  // `>=A`
  const atLeast = /^>=\s*(\S+)$/.exec(range.trim())
  if (atLeast !== null) return compare(version, atLeast[1] ?? '0.0.0') >= 0
  return false
}

/**
 * This package's peer range uses `A || B || C` for the three 0.2 lines: 0.2.0, 0.2.1 from 0.2.1-rc.5,
 * and 0.2.2 from 0.2.2-rc.1. Standard semver restricts prereleases to comparators with the same
 * [major, minor, patch], so `>=0.2.0-rc.2 <0.3.0-0` alone is not enough.
 */
function satisfies(version: string, range: string): boolean {
  return range.split('||').some((part) => satisfiesOne(version, part))
}

describe('dsh 版本兼容（peer 范围覆盖已安装版本）', () => {
  it('每个 peer 的已安装版本都落在声明范围内', () => {
    const checked: string[] = []
    for (const [name, range] of Object.entries(manifest.peerDependencies)) {
      if (name === 'react') continue
      let installed: string
      try {
        installed = (require(`${name}/package.json`) as { version: string }).version
      } catch {
        // Optional peer not installed: skip (that is exactly what optional means)
        continue
      }
      assert.ok(
        satisfies(installed, range),
        `${name}@${installed} 不在 peer 范围 ${range} 内（升 dsh 后忘了改 package.json？）`,
      )
      checked.push(`${name}@${installed}`)
    }
    assert.ok(checked.length >= 10, `只校验到 ${checked.length} 个包，安装可能不完整`)
  })

  it('peer 范围覆盖 0.2.0 / 0.2.1 / 0.2.2，且不放进 0.1.x / 0.3.x', () => {
    const supported = [
      '0.2.0-rc.2',
      '0.2.0',
      '0.2.1-rc.5',
      '0.2.1',
      '0.2.2-rc.5',
      '0.2.2',
    ]
    for (const [name, range] of Object.entries(manifest.peerDependencies)) {
      if (name === 'react' || name === '@deepseek-ai/cordis') continue
      for (const version of supported) {
        assert.ok(satisfies(version, range), `${name}: ${version} 应落在 ${range} 内`)
      }
      for (const version of ['0.1.2-rc.1', '0.3.0-rc.1']) {
        assert.ok(!satisfies(version, range), `${name}: ${version} 不应落在 ${range} 内`)
      }
    }
  })

  it('cordis peer 覆盖已安装版本（4.x）', () => {
    const range = manifest.peerDependencies['@deepseek-ai/cordis'] ?? ''
    const installed = (require('@deepseek-ai/cordis/package.json') as { version: string }).version
    assert.ok(satisfies(installed, range), `cordis@${installed} 不在 ${range} 内`)
  })
})
