/**
 * 构建产物规则：lib/ 只有 index.js / client.js / types；无 sourcemap；client 是闭包工厂。
 * 未构建时跳过，避免「先跑测试后构建」的流水线误报。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const LIB = fileURLToPath(new URL('../lib', import.meta.url))

test('lib/ 产物形状符合 DSH 插件契约', () => {
  if (!existsSync(LIB)) return
  const top = readdirSync(LIB, { withFileTypes: true })
  const js = top.filter(entry => entry.isFile() && entry.name.endsWith('.js')).map(entry => entry.name).sort()
  const others = top.filter(entry => entry.isFile() && !entry.name.endsWith('.js')).map(entry => entry.name)
  assert.deepEqual(js, ['client.js', 'index.js'])
  assert.deepEqual(others, [])
  assert.deepEqual(readdirSync(LIB).filter(name => name.endsWith('.js.map')), [])

  const client = readFileSync(join(LIB, 'client.js'), 'utf8')
  assert.ok(client.startsWith('window.__ModuleLoader__.load({ id: "@meiyukichan/dsh-magica-pwa"'))
  assert.ok(client.trimEnd().endsWith('return module.exports; } });'))
})
