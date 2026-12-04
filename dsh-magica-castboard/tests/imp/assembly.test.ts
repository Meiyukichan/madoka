/**
 * 装配层的单测：服务/工具注册、会话上下文构建、馆长可关、dispose 收口。
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, it } from 'node:test'
import assert from 'node:assert/strict'

import { assemble } from '../../src/host/imp/assembly.ts'
import { resolveConfig } from '../../src/host/imp/config.ts'
import { syncScaffold } from '../../src/host/imp/scaffold.ts'
import { scaffoldDir } from '../../src/host/imp/storage/paths.ts'
import { createEventLogger } from '@meiyukichan/dsh-magica-spellbook'

const PKG_SCAFFOLD = join(import.meta.dirname, '..', '..', 'resources', 'assistant-scaffold')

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
    // 归属 = 「我们的 issueId」（imp-tracks）×「link 的 assigneeSessionId」：
    // tracks 里还没有这条 issue，此时不算我们的。
    assert.equal(handle.sessions.isOurs('s1'), false)

    // 把 issueId 写进 tracks：通过 ensureIssue + 假 gateway
    handle.service.useGateway({
      // 建单的 assignee 只认共享库登录账号（本机 owner）。
      ownerAccount: () => 'yukino',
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

    // 注入通道收敛成 `taskContextsOf(issueId)`：castboard 建会话时把它们当具名上下文带进去。
    const sections = handle.taskContextsOf('issue-1')
    assert.equal(sections.length, 2)
    assert.equal(sections[0]?.name, 'imp-qq-persona')
    assert.ok(sections[0]?.text.includes('Never delete user files.'))
    assert.equal(sections[1]?.name, 'imp-qq-protocol')
    assert.ok(sections[1]?.text.includes('imp_qq_protocol'))
    assert.deepEqual(handle.taskContextsOf(undefined), [])
    assert.deepEqual(handle.taskContextsOf('issue-unknown'), [])
    handle.dispose()
  })

  it('starts and stops the curator timer', () => {
    const { ctx } = fakeCtx()
    const timers: Array<{ run: () => void | Promise<void>; ms: number }> = []
    let cleared = 0
    const config = resolveConfig({ root })
    const handle = assemble({
      ctx,
      config,
      log,
      setTimer: (run, ms) => {
        timers.push({ run, ms })
        return Symbol('timer')
      },
      clearTimer: () => { cleared += 1 },
    })
    handle.start()
    // 馆长首拍用「启动延迟」，不是整点间隔：启动后很快就蒸馏一次，之后才按间隔重复。
    assert.ok(timers.some(item => item.ms === config.distillFirstDelayMs), 'first curator tick uses the startup delay')
    assert.equal(timers.some(item => item.ms === config.distillIntervalMs), false, 'the interval is not the first delay')
    handle.dispose()
    assert.equal(cleared, timers.length)
  })
})
