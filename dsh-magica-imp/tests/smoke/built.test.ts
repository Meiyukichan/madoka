/**
 * 构建产物冒烟：证明 `lib/index.js` 能加载、`apply()` 能装配、`dispose()` 能收口。
 *
 * 这不是端到端（不装 profile、不拉真实会话），只钉住“产物本身没坏”：
 * 依赖解析、工具注册、服务 provide、effect 清理。
 */
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { after, describe, it } from 'node:test'
import assert from 'node:assert/strict'

const LIB = join(import.meta.dirname, '..', '..', 'lib', 'index.js')
const roots: string[] = []

after(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true })
})

interface FakeCtx {
  provided: Map<string, unknown>
  tools: unknown[]
  handlers: Map<string, (...args: unknown[]) => void>
  effects: Array<() => unknown>
  disposed: number
}

function fakeCtx(): { ctx: unknown; face: FakeCtx } {
  const face: FakeCtx = { provided: new Map(), tools: [], handlers: new Map(), effects: [], disposed: 0 }
  const ctx = {
    provide: (name: string, value: unknown) => {
      face.provided.set(name, value)
    },
    tools: {
      register: (tool: unknown) => {
        face.tools.push(tool)
        return () => undefined
      },
    },
    on: (name: string, handler: (...args: unknown[]) => void) => {
      face.handlers.set(name, handler)
      return () => face.handlers.delete(name)
    },
    get: () => undefined,
    effect: (callback: () => unknown) => {
      const dispose = callback()
      face.effects.push(dispose as () => unknown)
      return dispose
    },
  }
  return { ctx, face }
}

describe('built artifact smoke', () => {
  it('builds and loads with the declared exports', async () => {
    assert.equal(existsSync(LIB), true, 'lib/index.js 不存在：先跑 node scripts/build.mjs')
    const module = await import(pathToFileURL(LIB).href) as { name?: unknown; apply?: unknown }
    assert.equal(module.name, 'dsh-magica-imp')
    assert.equal(typeof module.apply, 'function')
  })

  it('applies against a fake host: service, tools, cleanup', async () => {
    const module = await import(pathToFileURL(LIB).href) as {
      apply: (ctx: unknown, config?: unknown) => void
    }
    const root = mkdtempSync(join(tmpdir(), 'imp-smoke-'))
    roots.push(root)
    const { ctx, face } = fakeCtx()

    module.apply(ctx, { root, curator: false })

    assert.equal(face.provided.has('imp'), true)
    const names = face.tools.map(tool => (tool as { name?: string }).name).sort()
    assert.deepEqual(names, ['imp_note', 'imp_response'])

    const service = face.provided.get('imp') as { status: () => { ready: boolean; root: string } }
    assert.equal(service.status().ready, true)
    assert.equal(service.status().root, root)

    // 收口：effect 的回调应能执行且不抛
    assert.equal(typeof face.effects[0], 'function')
    assert.doesNotThrow(() => face.effects[0]?.())
  })
})
