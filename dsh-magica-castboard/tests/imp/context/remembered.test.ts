/**
 * New imp_response parameters: remember (assistant replies in the current compaction window; after
 * compaction they are injected and cleared, and history is archived by date under
 * remember/<trackId>/archive/) and at (group chat @).
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  MAX_REMEMBERED_CHARS,
  MAX_REMEMBERED_REPLIES,
  RememberedStore,
  insertAfterProtocol,
  rememberedContextEntry,
} from '../../../src/host/imp/context/assistant-memory.ts'
import { buildProtocolXml } from '../../../src/host/imp/context/protocol-context.ts'
import { buildPersonaXml } from '../../../src/host/imp/context/persona-context.ts'
import {
  ContextReinjector,
  type DeliveryEntry,
  type PreStepDecision,
} from '../../../src/host/imp/context/reinject.ts'
import { rememberTrackRelative } from '../../../src/host/imp/storage/paths.ts'
import { buildImpResponseSpec } from '../../../src/host/imp/tools/imp-response.ts'

test('imp_response exposes remember / at and forwards them only when provided', async () => {
  const seen: Array<Record<string, unknown>> = []
  const tool = buildImpResponseSpec({
    respond: async (_sessionId, message) => {
      seen.push(message as unknown as Record<string, unknown>)
      return { ok: true }
    },
  })
  assert.equal((tool.parameters.remember as { type?: string }).type, 'boolean')
  assert.equal((tool.parameters.at as { type?: string }).type, 'string')

  await tool.execute({ text: 'hi', remember: true, at: ' ou_a ' }, { sessionId: 's1' })
  await tool.execute({ text: 'plain' }, { sessionId: 's1' })
  assert.deepEqual(seen[0], { text: 'hi', remember: true, at: 'ou_a' })
  assert.deepEqual(seen[1], { text: 'plain' })
})

test('protocol documents remember on imp_response but never mentions at', () => {
  const xml = buildProtocolXml({
    label: 'lark',
    trackId: 'track-1',
    mainIssueId: 'issue-1',
    issuesPath: 'issues.json',
    disciplinePath: 'persona/discipline.md',
  })
  assert.match(xml, /<arg name="remember" required="false">/)
  assert.ok(!xml.includes('name="at"'))
})

test('RememberedStore keeps now.json per track inside the assistant library and archives by local date', () => {
  const libraryDir = mkdtempSync(join(tmpdir(), 'imp-remember-'))
  try {
    const store = new RememberedStore()
    store.remember(libraryDir, 'track-1', 'first', 1_000)
    store.remember(libraryDir, 'track-1', 'second', 2_000)
    store.remember(libraryDir, 'track-2', 'other', 3_000)

    const nowFile = join(libraryDir, 'remember', 'track-1', 'now.json')
    assert.ok(existsSync(nowFile))
    const saved = JSON.parse(readFileSync(nowFile, 'utf8')) as {
      trackId: string
      messages: Array<{ text: string }>
    }
    assert.equal(saved.trackId, 'track-1')
    assert.deepEqual(saved.messages.map(message => message.text), ['first', 'second'])

    // After reopening the store (simulating a process restart), uncompacted messages are still readable.
    const reloaded = new RememberedStore()
    assert.deepEqual(reloaded.read(libraryDir, 'track-1').map(message => message.text), ['first', 'second'])
    assert.deepEqual(reloaded.read(libraryDir, 'track-2').map(message => message.text), ['other'])

    // Compaction: take and clear now; same-day entries archive into the first batch.
    const firstCompaction = new Date(2026, 11, 16, 13, 0, 0).getTime()
    assert.deepEqual(
      reloaded.consume(libraryDir, 'track-1', firstCompaction).map(message => message.text),
      ['first', 'second'],
    )
    assert.deepEqual(reloaded.read(libraryDir, 'track-1'), [])
    assert.equal(existsSync(nowFile), false)
    const archiveFile = join(libraryDir, 'remember', 'track-1', 'archive', '2026-12', '16.json')
    assert.ok(existsSync(archiveFile))
    const archive = JSON.parse(readFileSync(archiveFile, 'utf8')) as {
      trackId: string
      date: string
      batches: Array<{ compactedAt: number; messages: Array<{ text: string }> }>
    }
    assert.equal(archive.trackId, 'track-1')
    assert.equal(archive.date, '2026-12-16')
    assert.equal(archive.batches.length, 1)
    assert.equal(archive.batches[0]?.compactedAt, firstCompaction)
    assert.deepEqual(archive.batches[0]?.messages.map(message => message.text), ['first', 'second'])

    // The next compaction takes only the new window, while the same day's old batch is kept.
    reloaded.remember(libraryDir, 'track-1', 'third', 4_000)
    const secondCompaction = new Date(2026, 11, 16, 18, 0, 0).getTime()
    assert.deepEqual(
      reloaded.consume(libraryDir, 'track-1', secondCompaction).map(message => message.text),
      ['third'],
    )
    const history = reloaded.history(libraryDir, 'track-1', secondCompaction)
    assert.deepEqual(history.map(batch => batch.compactedAt), [firstCompaction, secondCompaction])
    assert.deepEqual(history.map(batch => batch.messages.map(message => message.text)), [
      ['first', 'second'],
      ['third'],
    ])
    // Another track's window is unaffected, and each archives separately.
    assert.deepEqual(reloaded.consume(libraryDir, 'track-2', secondCompaction).map(message => message.text), ['other'])
    assert.equal(existsSync(join(libraryDir, 'remember', 'track-2', 'archive', '2026-12', '16.json')), true)
  } finally {
    rmSync(libraryDir, { recursive: true, force: true })
  }
})

test('RememberedStore caps each window by count and total characters, keeping the newest', () => {
  const libraryDir = mkdtempSync(join(tmpdir(), 'imp-remember-cap-'))
  try {
    const store = new RememberedStore()
    for (let i = 0; i < MAX_REMEMBERED_REPLIES + 5; i++) {
      store.remember(libraryDir, 'count', `reply-${String(i)}`, 1_000 + i)
    }
    const replies = store.read(libraryDir, 'count')
    assert.equal(replies.length, MAX_REMEMBERED_REPLIES)
    assert.equal(replies[0]?.text, 'reply-5')
    assert.equal(replies[replies.length - 1]?.text, `reply-${String(MAX_REMEMBERED_REPLIES + 4)}`)

    store.remember(libraryDir, 'chars', 'x'.repeat(MAX_REMEMBERED_CHARS + 100), 2_000)
    const stored = store.read(libraryDir, 'chars')
    assert.equal(stored.length, 1)
    assert.ok((stored[0]?.text.length ?? 0) <= MAX_REMEMBERED_CHARS)
    assert.ok(stored[0]?.text.endsWith('…'))
  } finally {
    rmSync(libraryDir, { recursive: true, force: true })
  }
})

test('persona lists the remember library after memory with an on-demand search hint', () => {
  assert.equal(rememberTrackRelative('track-1'), 'remember/track-1/')
  const xml = buildPersonaXml({
    label: 'lark',
    appName: '桑多涅',
    templateName: '飞书助手',
    bot: 'cli_bot',
    owner: '',
    cwd: 'C:/assistant',
    disciplineRules: [],
    disciplinePath: 'persona/discipline.md',
    indexPath: 'index.md',
    personaDocs: [{ path: 'goals.md', description: 'Goals' }],
    memoryDocs: [{ path: 'lessons.md', description: 'Methods' }],
    skills: [],
    channels: [],
    blocks: [],
    rememberPath: rememberTrackRelative('track-1'),
  })
  const memoryIndex = xml.indexOf('<library name="memory"')
  const rememberIndex = xml.indexOf('<library name="remember"')
  assert.ok(memoryIndex !== -1 && rememberIndex !== -1 && memoryIndex < rememberIndex)
  assert.ok(xml.includes(
    '<library name="remember" path="remember/track-1/" hint="Your own important replies (remember:true); search here only when you need to recall what you told the user.">',
  ))
  assert.ok(xml.includes('<doc path="now.json">Current window: replies remembered since the last compaction</doc>'))
  assert.ok(xml.includes('<doc path="archive/">History: one JSON per compaction day, under archive/YYYY-MM/DD.json</doc>'))
})

test('RememberedStore skips malformed timestamps instead of throwing during compaction', () => {
  const libraryDir = mkdtempSync(join(tmpdir(), 'imp-remember-bad-'))
  try {
    const trackDir = join(libraryDir, 'remember', 'bad')
    mkdirSync(trackDir, { recursive: true })
    writeFileSync(join(trackDir, 'now.json'), JSON.stringify({
      version: 1,
      trackId: 'bad',
      messages: [
        { at: 1e20, text: 'out of Date range' },
        { at: 1_000, text: 'ok' },
      ],
    }), 'utf8')
    const store = new RememberedStore()
    assert.deepEqual(store.read(libraryDir, 'bad').map(message => message.text), ['ok'])
    const entry = rememberedContextEntry({ label: 'lark', bot: 'cli_bot', messages: store.read(libraryDir, 'bad') })
    assert.ok(entry?.text.includes('>ok</message>'))
  } finally {
    rmSync(libraryDir, { recursive: true, force: true })
  }
})

test('remembered context uses bot identity, chronological indices and no role attribute', () => {
  const entry = rememberedContextEntry({
    label: 'lark',
    bot: 'cli_bot',
    messages: [
      { at: Date.UTC(2026, 11, 16, 14, 20, 1), text: 'first <reply> & more' },
      { at: Date.UTC(2026, 11, 16, 14, 24, 18), text: 'second' },
    ],
  })
  assert.ok(entry)
  assert.equal(entry.name, 'imp-lark-context-remembered')
  assert.ok(entry.text.startsWith('<imp_lark_context_remembered count="2" hint="'))
  assert.ok(entry.text.includes(
    '<message bot="cli_bot" index="1" at="2026-12-16T14:20:01.000Z">first &lt;reply&gt; &amp; more</message>',
  ))
  assert.ok(entry.text.includes(
    '<message bot="cli_bot" index="2" at="2026-12-16T14:24:18.000Z">second</message>',
  ))
  assert.ok(!entry.text.includes('role='))
  assert.equal(rememberedContextEntry({ label: 'lark', bot: 'cli_bot', messages: [] }), undefined)
})

test('remembered context is inserted right after protocol', () => {
  const entries = [
    { name: 'imp-lark-persona' },
    { name: 'imp-lark-protocol' },
    { name: 'imp-lark-context-group' },
  ]
  const out = insertAfterProtocol(entries, 'imp-lark-protocol', { name: 'imp-lark-context-remembered' })
  assert.deepEqual(out.map(entry => entry.name), [
    'imp-lark-persona',
    'imp-lark-protocol',
    'imp-lark-context-remembered',
    'imp-lark-context-group',
  ])
})

test('ContextReinjector only renders remembered replies when re-injecting after compaction', async () => {
  type PreStepListener = (payload: unknown, next: () => Promise<PreStepDecision>) => Promise<PreStepDecision>
  const flags: Array<boolean | undefined> = []
  const preSteps: PreStepListener[] = []
  const sessionEvents: Array<(session: unknown, event: unknown) => void> = []
  const ctx = {
    on: (name: string, listener: PreStepListener, opts?: { prepend?: boolean }) => {
      if (name === 'agent/pre-step') {
        assert.deepEqual(opts, { prepend: true })
        preSteps.push(listener)
        return () => undefined
      }
      sessionEvents.push(listener as never)
      return () => undefined
    },
  }
  const base: readonly DeliveryEntry[] = [{ name: 'imp-lark-protocol', text: '<protocol/>' }]
  const remembered: DeliveryEntry = { name: 'imp-lark-context-remembered', text: '<remembered/>' }
  const reinjector = new ContextReinjector({
    routeOf: () => ({ appId: 'app-1', trackId: 't-1' }),
    render: (_sessionId, options) => {
      flags.push(options?.afterCompaction)
      return options?.afterCompaction === true ? [...base, remembered] : base
    },
    agentOf: () => ({ ctx, session: { snapshotEvents: () => [] } }),
    log: () => undefined,
  })
  const continueStep = async (): Promise<PreStepDecision> => ({ kind: 'continue', messages: [] })

  assert.equal(reinjector.attach('s-1'), true)
  const first = await preSteps[0]!({}, continueStep)
  assert.deepEqual(flags, [undefined])
  assert.equal((first.messages ?? []).length, 1)

  sessionEvents[0]!({}, { type: 'compaction/end', data: {} })
  assert.deepEqual(flags, [undefined, true])
  const after = await preSteps[0]!({}, continueStep)
  const messages = (after.messages ?? []) as Array<{ source?: { kind: string } }>
  assert.equal(messages.length, 2)
  assert.equal(messages[1]?.source?.kind, 'imp-lark-context-remembered')
  reinjector.dispose()
})
