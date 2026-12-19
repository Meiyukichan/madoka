import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readdirSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

const LIB = fileURLToPath(new URL('../lib', import.meta.url))

/**
 * Artifact rules (repo hard constraints):
 * - `lib/` may contain only `index.js`, `client.js`, and `types/**` (declaration files);
 * - **no `*.js.map` files are allowed**.
 *
 * Skipped when not built (no `lib/`), to avoid false alarms in pipelines that run tests before building.
 */
describe('构建产物', () => {
  it('lib/ 不含 *.js.map', () => {
    if (!existsSync(LIB)) return
    const maps = readdirSync(LIB).filter(name => name.endsWith('.js.map'))
    assert.deepEqual(maps, [], `lib/ 里出现了 sourcemap：${maps.join(', ')}`)
  })

  it('lib/ 顶层只有两个 JS 与 types 目录', () => {
    if (!existsSync(LIB)) return
    const top = readdirSync(LIB, { withFileTypes: true })
    const js = top.filter(entry => entry.isFile() && entry.name.endsWith('.js')).map(entry => entry.name).sort()
    const others = top.filter(entry => entry.isFile() && !entry.name.endsWith('.js')).map(entry => entry.name)
    assert.deepEqual(js, ['client.js', 'index.js'])
    assert.deepEqual(others, [], `lib/ 里出现了非 JS 文件：${others.join(', ')}`)
  })
})
