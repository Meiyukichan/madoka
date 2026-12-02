/**
 * 装配层的单测：服务/工具注册、会话上下文构建、馆长可关、dispose 收口。
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, it } from 'node:test'
import assert from 'node:assert/strict'

import { assemble } from '../src/host/assembly.ts'
import { resolveConfig } from '../src/host/config.ts'
import { syncScaffold } from '../src/host/scaffold.ts'
import { scaffoldDir } from '../src/host/storage/paths.ts'
import { createEventLogger } from '@meiyukichan/dsh-magica-spellbook'

const PKG_SCAFFOLD = join(import.meta.dirname, '..', 'resources', 'scaffold')

let root: string
let log = createEventLogger('imp-test') as never

function fakeCtx(): {
  ctx: unknown
  handlers: Map<string, (...args: unknown[]) => void>
  tools: unknown[]
  provided: Map<string, unknown>
} {
  const handlers = new Map<string, (...args: unknown[]) => void>()
  const tools: unknown[] = []
  const provided = new Map<string, unknown>()
  const ctx = {
    on(name: string, handler: (...args: unknown[]) => void) {
      handlers.set(name, handler)
      return () => handlers.delete(name)
    },
    get() {
      return undefined
    },
    provide(name: string, value: unknown) {
      provided.set(name, value)
    },
    tools: { register: (tool: unknown) => { tools.push(tool) } },
  }
  return { ctx, handlers, tools, provided }
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'imp-assembly-'))
  mkdirSync(scaffoldDir(root), { recursive: true })
  syncScaffold(PKG_SCAFFOLD, root, scaffoldDir(root))
  log = createEventLogger('imp-test') as never
})

afterEach(() => {
  rmSync(root, { recursive: true, force: true })
})

describe('assemble', () => {
  it('registers both tool specs', () => {
    const { ctx, tools } = fakeCtx()
    const handle = assemble({
      ctx,
      config: resolveConfig({ root }),
      log,
      curator: false,
    })
    const names = tools.map(tool => (tool as { name: string }).name).sort()
    assert.deepEqual(names, ['imp_note', 'imp_response'])
    handle.dispose()
  })

  it('builds persona + protocol for a known session', async () => {
    const { ctx, handlers } = fakeCtx()
    const handle = assemble({ ctx, config: resolveConfig({ root }), log, curator: false })

    // 造一个助手 + 频道 + issue
    await handle.service.templates.publish({
      templateId: 'qq-butler',
      label: 'qq',
      name: { zh: '知识管家' },
      description: '整理资料',
      plugin: '@acme/plugin',
    })
    const created = await handle.service.apps.create({
      name: 'Butler',
      templateId: 'qq-butler',
      account: { bot: 'bot', owner: 'r1' },
    })
    assert.equal(created.ok, true)
    if (!created.ok) return
    writeFileSync(join(created.app.libraryDir, 'persona', 'discipline.md'), '# Discipline\n\n## Built-in\n- Never delete user files.\n', 'utf8')

    const trackId = handle.service.tracks.createTrack(created.app.appId, { label: '测试群' }).trackId
    // 直接给账本写 issueId（跳过 gateway）
    const track = handle.service.tracks.getTrack(created.app.appId, trackId)
    assert.ok(track)

    // 用假关系表 + 直接重建注册表
    handle.sessions.rebuild({ revision: 1, links: { 'issue-1': { assigneeSessionId: 's1' } } })
    assert.equal(handle.sessions.isOurs('s1'), false)

    // 把 issueId 写进 tracks：通过 ensureIssue + 假 gateway
    handle.service.useGateway({
      async submit() {
        return { ok: true, issueId: 'issue-1' }
      },
      async status() {
        return { status: 'running' }
      },
      async addComment() {
        return { ok: true, commentId: 'c1' }
      },
      async uploadAttachment() {
        return { ok: true }
      },
    })
    await handle.service.tracks.ensureIssue(created.app.appId, trackId)
    handle.sessions.rebuild({ revision: 1, links: { 'issue-1': { assigneeSessionId: 's1' } } })
    assert.equal(handle.sessions.isOurs('s1'), true)

    // 触发 agent/created：应从 buildSessionContext 产出两条上下文
    const injected: Array<{ source: { kind: string; sections?: Array<{ name: string; text: string }> } }> = []
    const agents = new Map([['s1', { id: 's1', inject: (message: unknown) => { injected.push(message as never) } }]])
    const withAgents = {
      ...(ctx as object),
      get(name: string) {
        return name === 'agents' ? { get: (id: string) => agents.get(id) } : undefined
      },
      on(name: string, handler: (...args: unknown[]) => void) {
        handlers.set(name, handler)
        return () => handlers.delete(name)
      },
    }
    const handle2 = assemble({ ctx: withAgents, config: resolveConfig({ root }), log, curator: false })
    handle2.sessions.rebuild({ revision: 1, links: { 'issue-1': { assigneeSessionId: 's1' } } })
    handle2.sessions.rebuild({ revision: 1, links: { 'issue-1': { assigneeSessionId: 's1' } } })

    handlers.get('agent/created')?.({ agent: { id: 's1' } })
    assert.equal(injected.length, 2)
    assert.equal(injected[0]?.source.kind, 'imp-qq-persona')
    assert.ok(injected[0]?.source.sections?.[0]?.text.includes('Never delete user files.'))
    assert.equal(injected[1]?.source.kind, 'imp-qq-protocol')
    assert.ok(injected[1]?.source.sections?.[0]?.text.includes('imp_qq_protocol'))
    handle2.dispose()
    handle.dispose()
  })

  it('starts and stops the curator timer', () => {
    const { ctx } = fakeCtx()
    const timers: Array<{ run: () => void | Promise<void>; ms: number }> = []
    let cleared = 0
    const handle = assemble({
      ctx,
      config: resolveConfig({ root }),
      log,
      setTimer: (run, ms) => {
        timers.push({ run, ms })
        return Symbol('timer')
      },
      clearTimer: () => { cleared += 1 },
    })
    handle.start()
    assert.ok(timers.some(item => item.ms === resolveConfig({ root }).distillIntervalMs))
    handle.dispose()
    assert.equal(cleared, timers.length)
  })
})
