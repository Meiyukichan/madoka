/**
 * Assembly-layer unit tests: service/tool registration, session context building, curator can
 * be disabled, and dispose cleanup.
 */
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, it } from 'node:test'
import assert from 'node:assert/strict'

import { RememberedStore } from '../../src/host/imp/context/assistant-memory.ts'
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

    // Create an assistant + channel + issue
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
    // Write issueId straight into the ledger (skipping the gateway)
    const track = handle.service.tracks.getTrack(created.app.appId, trackId)
    assert.ok(track)

    // Use a fake relation table + rebuild the registry directly
    handle.sessions.rebuild({ revision: 1, links: { 'issue-1': { assigneeSessionId: 's1' } } })
    // Ownership = "our issueId" (imp-tracks) × "the link's assigneeSessionId": tracks does not
    // have this issue yet, so at this point it is not ours.
    assert.equal(handle.sessions.isOurs('s1'), false)

    // Write issueId into tracks: via ensureIssue + a fake gateway
    handle.service.useGateway({
      // The assignee for issue creation only accepts the shared library login account (this machine's owner).
      ownerAccount: () => 'demo-account',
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

    // Injection channels converge into `taskContextsOf(issueId)`: when castboard creates a session,
    // it carries them in as named context.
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

  it('re-injects persona/protocol/custom contexts and only the current remember window after compaction', async () => {
    const { ctx } = fakeCtx()
    const handle = assemble({ ctx, config: resolveConfig({ root }), log, curator: false })
    try {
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
      const trackId = handle.service.tracks.createTrack(created.app.appId, { label: '测试群' }).trackId
      handle.sessions.rebuild({ revision: 1, links: { 'issue-1': { assigneeSessionId: 's1' } } })
      handle.service.useGateway({
        ownerAccount: () => 'demo-account',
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

      const offContext = handle.service.contexts.register({
        id: 'demo',
        position: 'after',
        render: () => [{ tag: 'demo', text: 'custom context' }],
      })
      const store = new RememberedStore()
      store.remember(created.app.libraryDir, trackId, 'first <remembered> & more', 1_700_000_000_000)

      // Normal injection: persona lists the remember library, but there is no remember context.
      const initial = handle.contextsOfSession('s1')
      assert.deepEqual(initial.map(entry => entry.name), [
        'imp-qq-persona',
        'imp-qq-protocol',
        'imp-qq-context-demo',
      ])
      assert.ok(initial[0]?.text.includes(`<library name="remember" path="remember/${trackId}/"`))

      // After compaction: persona / protocol / custom context / remember are all reinjected;
      // remember follows protocol and comes before the after custom context.
      const compacted = handle.contextsOfSession('s1', { afterCompaction: true })
      assert.deepEqual(compacted.map(entry => entry.name), [
        'imp-qq-persona',
        'imp-qq-protocol',
        'imp-qq-context-remembered',
        'imp-qq-context-demo',
      ])
      const remembered = compacted[2]
      assert.ok(remembered?.text.includes(
        '<message bot="bot" index="1" at="2023-11-14T22:13:20.000Z">first &lt;remembered&gt; &amp; more</message>',
      ))
      assert.equal(existsSync(join(created.app.libraryDir, 'remember', trackId, 'now.json')), false)
      assert.equal(existsSync(join(created.app.libraryDir, 'remember', trackId, 'archive')), true)

      // The next compaction has no new remember: the old range is not carried again.
      const next = handle.contextsOfSession('s1', { afterCompaction: true })
      assert.deepEqual(next.map(entry => entry.name), [
        'imp-qq-persona',
        'imp-qq-protocol',
        'imp-qq-context-demo',
      ])
      offContext()
    } finally {
      handle.dispose()
    }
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
    // The curator's first tick uses the "startup delay", not the on-the-hour interval: it distills
    // soon after startup and only then repeats at the interval.
    assert.ok(timers.some(item => item.ms === config.distillFirstDelayMs), 'first curator tick uses the startup delay')
    assert.equal(timers.some(item => item.ms === config.distillIntervalMs), false, 'the interval is not the first delay')
    handle.dispose()
    assert.equal(cleared, timers.length)
  })
})
