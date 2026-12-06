/**
 * 记事与馆长的单测：追加/游标/批次、成功判定、noop 重试、停车、去重与通道过滤。
 */
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, it } from 'node:test'
import assert from 'node:assert/strict'

import { Curator } from '../../../src/host/imp/curator/service.ts'
import { FAILED_OPEN_BACKOFF_MS, defaultChannels, type CuratorChannel } from '../../../src/host/imp/curator/schema.ts'
import { appendNote, lineCount, readSince } from '../../../src/host/imp/notes/queue.ts'
import type { ImpNoteEntry } from '../../../src/host/imp/notes/schema.ts'
import { buildImpNoteSpec } from '../../../src/host/imp/tools/imp-note.ts'
import { appDir, curatorFile, queueFile } from '../../../src/host/imp/storage/paths.ts'

let root: string
let clock = 1_000

function entry(overrides: Partial<ImpNoteEntry> = {}): ImpNoteEntry {
  return {
    at: '2026-12-02T10:20:00.000Z',
    channel: 'memory',
    kind: 'task',
    appId: 'app-1',
    what_done: 'did a thing',
    ...overrides,
  }
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'imp-notes-'))
  clock = 1_000
})

afterEach(() => {
  rmSync(root, { recursive: true, force: true })
})

describe('queue', () => {
  it('appends one JSON line and reads it back', () => {
    assert.equal(appendNote(root, 'app-1', entry()).ok, true)
    const file = queueFile(root, 'app-1', 'memory')
    assert.equal(lineCount(file), 1)
    assert.deepEqual(readSince(file, 0).length, 1)
    assert.deepEqual(readSince(file, 1), [])
  })

  it('compacts empty fields and rejects oversized notes', () => {
    appendNote(root, 'app-1', entry({ what_done: '', errors: '  ' }))
    const line = readSince(queueFile(root, 'app-1', 'memory'), 0)[0] as string
    assert.ok(!line.includes('what_done'))
    assert.ok(!line.includes('errors'))

    const huge = appendNote(root, 'app-1', entry({ what_done: 'x'.repeat(9000) }))
    assert.equal(huge.ok, false)
    if (!huge.ok) assert.equal(huge.error, 'note-too-large')
  })
})

describe('imp_note tool', () => {
  const deps = (overrides: Record<string, unknown> = {}) => ({
    resolveSession: () => ({ appId: 'app-1', trackId: 't1', issueId: 'i1' }),
    isChannelAllowed: (channel: string) => channel === 'memory' || channel === 'persona',
    append: () => ({ ok: true }),
    channelLines: () => ['- memory: what happened', '- docs: custom'],
    now: () => 0,
    ...overrides,
  })

  it('rejects unknown or disallowed channels', async () => {
    const tool = buildImpNoteSpec(deps())
    assert.deepEqual(await tool.execute({ channel: 'nope', kind: 'task' }, { sessionId: 's1' }), { ok: false, error: 'channel-not-for-template' })
    assert.deepEqual(await tool.execute({ channel: 'memory', kind: 'nope' }, { sessionId: 's1' }), { ok: false, error: 'kind-invalid' })
  })

  it('writes a compacted entry', async () => {
    const written: ImpNoteEntry[] = []
    const tool = buildImpNoteSpec(deps({ append: (input: { entry: ImpNoteEntry }) => { written.push(input.entry); return { ok: true } } }))
    const result = await tool.execute({
      channel: 'memory',
      kind: 'task',
      outcome: 'done',
      what_done: ' shipped the thing ',
      errors: '',
      skill: { action: 'update', id: 'web-search' },
    }, { sessionId: 's1' })
    assert.deepEqual(result, { ok: true, channel: 'memory' })
    assert.equal(written[0]?.appId, 'app-1')
    assert.equal(written[0]?.what_done, 'shipped the thing')
    assert.equal(written[0]?.errors, undefined)
    assert.deepEqual(written[0]?.skill, { action: 'update', id: 'web-search' })
    assert.match(written[0]?.at ?? '', /^\d{4}-\d{2}-\d{2}T/)
  })
})

describe('curator', () => {
  function setup(run: (target: { channel: string; writes: readonly string[] }) => Promise<{ completed: boolean; error?: string }>) {
    const channels = defaultChannels()
    let calls = 0
    // How many sessions the fake runner opened. A real runner opens one whenever the
    // ledger holds no id it can resume, so the fake reports a fresh id on each `run`.
    let opened = 0
    let dropped = 0
    const curator = new Curator({
      root,
      apps: {
        list: () => [{
          appId: 'app-1',
          name: 'Butler',
          label: '测试群',
          plugin: '@acme/plugin',
          templateId: 'qq-butler',
          account: { bot: 'b', owner: 'r1' },
          createdAt: 0,
          updatedAt: 0,
          libraryDir: appDir(root, 'app-1'),
        }],
      },
      templates: { get: () => ({ templateId: 'qq-butler', label: 'qq' }) as never },
      channels: () => channels,
      runner: {
        async run(target, resumeSessionId, onSession) {
          calls += 1
          // Resume when the ledger knows a session, otherwise open a new one — and tell
          // the ledger right away, before the turn's outcome is known.
          if (resumeSessionId === undefined) opened += 1
          onSession?.(resumeSessionId ?? `session-${String(opened)}`, resumeSessionId !== undefined)
          return run(target)
        },
        async drop() { dropped += 1 },
      },
      now: () => clock,
    })
    return { curator, calls: () => calls, opened: () => opened, dropped: () => dropped }
  }

  it('advances the cursor only when the channel writes something', async () => {
    appendNote(root, 'app-1', entry({ channel: 'memory' }))
    appendNote(root, 'app-1', entry({ channel: 'persona' }))
    appendNote(root, 'app-1', entry({ channel: 'skill' }))
    const dir = appDir(root, 'app-1')
    mkdirSync(dir, { recursive: true })

    const { curator } = setup(async target => {
      if (target.channel === 'memory') writeFileSync(join(dir, 'index.md'), 'fresh', 'utf8')
      return { completed: true }
    })
    const summary = await curator.tick()
    assert.equal(summary.turns, 3)
    assert.equal(summary.succeeded, 1)
    assert.equal(summary.failed, 2)
    assert.equal(curator.status().queues['app-1']?.memory?.consumed, 1)
    // 没写出文件的通道：游标不动，但记下这次失败，重启后计数保留。
    assert.deepEqual(curator.status().queues['app-1']?.persona, { consumed: 0, attempts: 1 })
  })

  it('keeps the failure count across a restart', async () => {
    // 失败次数记在台账里：重启后接着数，三次就停车；记在内存里的话每次重启都会清零。
    appendNote(root, 'app-1', entry({ channel: 'memory' }))
    mkdirSync(appDir(root, 'app-1'), { recursive: true })
    const apps = { list: () => [{ appId: 'app-1', templateId: 'qq-butler', name: 'B', label: 'L', plugin: 'p', account: { bot: 'b', owner: 'o' }, createdAt: 0, updatedAt: 0, libraryDir: '' }] }
    const templates = { get: () => ({ templateId: 'qq-butler', label: 'qq' }) as never }
    const failing = { async run() { return { completed: false, error: 'boom' } }, async drop() {} }

    const first = new Curator({ root, apps, templates, channels: () => defaultChannels(), runner: failing, now: () => clock })
    await first.tick()
    // A failed turn starts a backoff. The curator runs about once an hour, far longer
    // than that, so a later tick happens after it has expired.
    clock += FAILED_OPEN_BACKOFF_MS
    await first.tick()
    assert.equal(first.status().queues['app-1']?.memory?.attempts, 2)

    // 重启：新的 Curator 实例从台账读回计数，第三次失败就停车。
    const second = new Curator({ root, apps, templates, channels: () => defaultChannels(), runner: failing, now: () => clock })
    clock += FAILED_OPEN_BACKOFF_MS
    const summary = await second.tick()
    assert.equal(summary.parked, 1)
    assert.equal(second.status().queues['app-1']?.memory?.attempts, undefined, 'parking resets the count')
  })

  it('parks a batch after three consecutive failures and advances', async () => {
    appendNote(root, 'app-1', entry({ channel: 'memory' }))
    const dir = appDir(root, 'app-1')
    mkdirSync(dir, { recursive: true })

    const { curator, opened } = setup(async () => ({ completed: false, error: 'boom' }))
    await curator.tick()
    clock += FAILED_OPEN_BACKOFF_MS
    await curator.tick()
    clock += FAILED_OPEN_BACKOFF_MS
    const third = await curator.tick()
    assert.equal(third.parked, 1)
    assert.equal(curator.status().queues['app-1']?.memory?.consumed, 1)

    const failed = readdirSync(join(dir, 'queue')).filter(name => name.includes('.failed-'))
    assert.equal(failed.length, 1)
    // Three failed turns, one session: the id is recorded as soon as the session opens,
    // so every later turn resumes instead of opening another "我的助手馆长".
    assert.equal(opened(), 1)
  })

  it('never lets distillation reach person.md', () => {
    // person.md 只来自创建参数、之后归人：它不在 writes 里，判定「写没写」时根本不参与，
    // <writes> 告诉模型的路径里也没有它。这比指引里的一句 never-touch 更硬。
    const persona = defaultChannels().find(channel => channel.id === 'persona')
    assert.ok(persona !== undefined)
    assert.equal(persona.writes.some(path => path.includes('person.md')), false)
    assert.ok(persona.guidance.includes('Never touch person.md'))
  })

  it('carries the character.md format in the guidance, since its template is empty', () => {
    // character.md 的模板是空文件（底层设定不许有注释或示例），写法只能写在指引里。
    const persona = defaultChannels().find(channel => channel.id === 'persona')
    assert.ok(persona !== undefined)
    assert.ok(persona.guidance.includes('character.md'))
    assert.ok(persona.guidance.includes('350'))
    assert.ok(persona.guidance.includes('[observed YYYY-MM-DD]'))
  })

  it('sees a channel registered after the curator was constructed', async () => {
    // Access plugins register their channels during apply, i.e. after this object exists.
    // Snapshotting the list made a freshly registered channel invisible forever: its tool and
    // its scaffold existed, but nobody ever drained its queue.
    mkdirSync(appDir(root, 'app-1'), { recursive: true })
    let live: readonly CuratorChannel[] = []
    const curator = new Curator({
      root,
      apps: { list: () => [{ appId: 'app-1', templateId: 'qq-butler', name: 'B', label: 'L', plugin: 'p', account: { bot: 'b', owner: 'o' }, createdAt: 0, updatedAt: 0, libraryDir: '' }] },
      templates: { get: () => ({ templateId: 'qq-butler', label: 'qq' }) as never },
      channels: () => live,
      runner: { async run() { return { completed: true } }, async drop() {} },
      now: () => clock,
    })
    assert.equal((await curator.tick()).scanned, 0)
    live = [{ id: 'docs', writes: ['docs'], guidance: 'write docs', labels: ['qq'] }]
    appendNote(root, 'app-1', entry({ channel: 'docs' }))
    // Scanned counts applicable channels; the point is that the new one is picked up.
    assert.equal((await curator.tick()).scanned, 1)
  })

  it('does not open a session while the failure backoff is running', async () => {
    appendNote(root, 'app-1', entry({ channel: 'memory' }))
    const { curator, calls, opened } = setup(async () => ({ completed: false, error: 'boom' }))
    await curator.tick()
    assert.equal(opened(), 1)
    // Ticks inside the backoff window neither run a turn nor count as an attempt.
    await curator.tick()
    await curator.tick()
    assert.equal(calls(), 1)
    assert.equal(curator.status().queues['app-1']?.memory?.attempts, 1)
    // Once the window has passed the batch is retried.
    clock += FAILED_OPEN_BACKOFF_MS
    await curator.tick()
    assert.equal(calls(), 2)
  })

  it('drops the session after a failed turn so the next one starts clean', async () => {
    appendNote(root, 'app-1', entry({ channel: 'memory' }))
    mkdirSync(appDir(root, 'app-1'), { recursive: true })
    const { curator, dropped } = setup(async () => ({ completed: false, error: 'boom' }))
    await curator.tick()
    assert.equal(dropped(), 1)
  })

  it('skips channels that do not apply to the label', async () => {
    appendNote(root, 'app-1', entry())
    const channels: CuratorChannel[] = [
      { id: 'docs', writes: ['docs'], guidance: 'x', labels: ['wecom'] },
    ]
    const curator = new Curator({
      root,
      apps: { list: () => [{ appId: 'app-1', templateId: 'qq-butler', name: 'B', label: 'L', plugin: 'p', account: { bot: 'b', owner: 'o' }, createdAt: 0, updatedAt: 0, libraryDir: '' }] },
      templates: { get: () => ({ templateId: 'qq-butler', label: 'qq' }) as never },
      channels: () => channels,
      runner: { async run() { return { completed: true } }, async drop() {} },
      now: () => clock,
    })
    const summary = await curator.tick()
    assert.equal(summary.scanned, 0)
  })

  it('records the session id as soon as it opens and hands it back on the next run', async () => {
    appendNote(root, 'app-1', entry({ channel: 'memory' }))
    const dir = appDir(root, 'app-1')
    mkdirSync(dir, { recursive: true })

    // 首拍：台账里没有会话 → runner 新建并在打开时就报回 id → 立刻落台账。
    const first = setup(async () => {
      writeFileSync(join(dir, 'index.md'), 'fresh', 'utf8')
      return { completed: true }
    })
    await first.curator.tick()
    assert.equal(first.curator.status().sessionId, 'session-1')

    // 下一拍：台账里的 id 原样交给 runner，重启后才能续跑同一条会话。
    appendNote(root, 'app-1', entry({ channel: 'memory' }))
    const seen: Array<string | undefined> = []
    const second = new Curator({
      root,
      apps: { list: () => [{ appId: 'app-1', templateId: 'qq-butler', name: 'B', label: 'L', plugin: 'p', account: { bot: 'b', owner: 'o' }, createdAt: 0, updatedAt: 0, libraryDir: '' }] },
      templates: { get: () => ({ templateId: 'qq-butler', label: 'qq' }) as never },
      channels: () => defaultChannels(),
      runner: {
        async run(_target, resumeSessionId, onSession) {
          seen.push(resumeSessionId)
          onSession?.(resumeSessionId ?? 'session-new', resumeSessionId !== undefined)
          writeFileSync(join(dir, 'index.md'), `fresh-${String(seen.length)}`, 'utf8')
          return { completed: true }
        },
        async drop() {},
      },
      now: () => clock,
    })
    await second.tick()
    assert.deepEqual(seen, ['session-1'])
  })

  it('keeps the session id when a turn fails, so the next turn resumes instead of opening another', async () => {
    // This is the bug that stacked up dozens of "我的助手馆长" sessions: the id used to
    // be recorded only after a successful turn, so each failed turn forgot the session
    // it had just opened and the next tick opened a new one.
    appendNote(root, 'app-1', entry({ channel: 'memory' }))
    mkdirSync(appDir(root, 'app-1'), { recursive: true })
    const { curator, opened } = setup(async () => ({ completed: false, error: 'boom' }))
    await curator.tick()
    assert.equal(curator.status().sessionId, 'session-1', 'the id is on the ledger although the turn failed')
    clock += FAILED_OPEN_BACKOFF_MS
    await curator.tick()
    clock += FAILED_OPEN_BACKOFF_MS
    await curator.tick()
    assert.equal(opened(), 1, 'three failed turns, still one session')
  })

  it('clears the saved session when it is still live in another process', async () => {
    appendNote(root, 'app-1', entry({ channel: 'memory' }))
    mkdirSync(appDir(root, 'app-1'), { recursive: true })
    // 先在台账里放一个会话 id，模拟上一拍留下的续跑目标。
    writeFileSync(
      curatorFile(root),
      JSON.stringify({ version: 1, sessionId: 'session-stale', queues: {}, failureCount: 0 }),
      'utf8',
    )
    const curator = new Curator({
      root,
      apps: { list: () => [{ appId: 'app-1', templateId: 'qq-butler', name: 'B', label: 'L', plugin: 'p', account: { bot: 'b', owner: 'o' }, createdAt: 0, updatedAt: 0, libraryDir: '' }] },
      templates: { get: () => ({ templateId: 'qq-butler', label: 'qq' }) as never },
      channels: () => defaultChannels(),
      runner: { async run() { return { completed: false, error: 'still live', code: 'SESSION_LIVE' } }, async drop() {} },
      now: () => clock,
    })
    await curator.tick()
    // 续跑的会话被别的进程占用：清掉台账里的 id，下一拍才会新建，而不是每拍都撞同一个会话。
    assert.equal(curator.status().sessionId, '')
  })
})
