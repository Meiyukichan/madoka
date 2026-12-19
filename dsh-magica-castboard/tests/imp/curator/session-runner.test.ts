/**
 * Unit tests for the curator session: one named context delivered every turn, the compaction
 * callback, and failures not thrown outward.
 */
import { describe, it } from 'node:test'
import assert from 'node:assert/strict'

import { buildCuratorContext, curatorInstruction, templatePathsOf } from '../../../src/host/imp/curator/context.ts'
import { CuratorSessionRunner, type CuratorOpenOptions } from '../../../src/host/imp/curator/session-runner.ts'
import type { CuratorTarget } from '../../../src/host/imp/curator/service.ts'

const target: CuratorTarget = {
  appId: 'app-1',
  appName: 'Knowledge Butler',
  channel: 'memory',
  cwd: 'C:\\…\\partner\\app-1',
  batchFile: 'C:\\…\\queue\\memory.batch-1.jsonl',
  writes: ['memory', 'index.md'],
  pending: 3,
  guidance: 'Rebuild index.md last.',
}

function fakeHandle(settlement: { completed: boolean } = { completed: true }) {
  const sent: string[] = []
  return {
    id: 'session-1',
    resumed: false,
    firstTurn: Promise.resolve({ completed: true, texts: [] as string[] }),
    async followup() {
      return { completed: true, texts: [] as string[] }
    },
    async followupNamedContext(entries: { name: string; text: string } | readonly { name: string; text: string }[]) {
      const list = Array.isArray(entries) ? entries : [entries]
      for (const entry of list) sent.push(`${entry.name}:${entry.text}`)
      return { completed: settlement.completed, texts: [] as string[] }
    },
    cancel() {},
    async dispose() {},
    sent,
  }
}

describe('buildCuratorContext', () => {
  it('carries standard fields, templates and guidance', () => {
    const xml = buildCuratorContext(target, 'C:\\data\\scaffold')
    assert.ok(xml.includes('<app_id>app-1</app_id>'))
    assert.ok(xml.includes('<channel>memory</channel>'))
    assert.ok(xml.includes('<batch_file>C:\\…\\queue\\memory.batch-1.jsonl</batch_file>'))
    assert.ok(xml.includes('<writes>memory, index.md</writes>'))
    assert.ok(xml.includes('<index>C:\\data\\scaffold\\index.md</index>'))
    assert.ok(xml.includes('<new_event>C:\\data\\scaffold\\memory\\events\\_template.md</new_event>'))
    assert.ok(xml.includes('<channel_guidance>Rebuild index.md last.</channel_guidance>'))
    assert.ok(xml.includes('<pending>3</pending>'))
  })

  it('escapes text', () => {
    const xml = buildCuratorContext({ ...target, appName: 'A & B' }, '/s')
    assert.ok(xml.includes('A &amp; B'))
  })

  it('maps channel templates', () => {
    assert.ok('skills' in templatePathsOf('skill'))
    assert.ok('new_relationship' in templatePathsOf('persona'))
    assert.equal(curatorInstruction('memory').includes('index.md'), true)
    assert.equal(curatorInstruction('skill').includes('skills.json'), true)
  })
})

describe('CuratorSessionRunner', () => {
  it('opens once and sends instruction + context per turn', async () => {
    const opens: CuratorOpenOptions[] = []
    const handle = fakeHandle()
    const runner = new CuratorSessionRunner({
      cwd: '/partner',
      protocolText: 'PROTOCOL',
      scaffoldDir: '/scaffold',
      open: async options => {
        opens.push(options)
        return handle as never
      },
    })

    const reported: Array<[string, boolean]> = []
    const first = await runner.run(target, undefined, (id, resumed) => { reported.push([id, resumed]) })
    const second = await runner.run({ ...target, channel: 'skill' }, undefined, (id, resumed) => { reported.push([id, resumed]) })
    assert.deepEqual(first, { completed: true })
    assert.deepEqual(second, { completed: true })
    // Every turn reports the real session id as soon as the session is open, so the
    // ledger can record it before the outcome of the turn is known.
    assert.deepEqual(reported, [['session-1', false], ['session-1', false]])
    assert.equal(opens.length, 1)
    // First turn has no ledger session id: create new without a sessionId.
    assert.equal(opens[0]?.sessionId, undefined)
    assert.equal(opens[0]?.sections[0]?.name, 'imp-curator-protocol')
    assert.equal(opens[0]?.sections[0]?.text, 'PROTOCOL')
    assert.deepEqual(opens[0]?.agentOptions, { permission: 'workspace-write' })
    assert.equal(handle.sent.length, 2)
    assert.ok(handle.sent[0]?.startsWith('imp-curator-context:'))
    assert.ok(handle.sent[0]?.includes('Write the documents under memory/'))
  })

  it('reports the session id even when the turn fails', async () => {
    // The ledger must learn the id before the outcome is known: recording it only after
    // success made every failed turn forget the session and open another one.
    const handle = fakeHandle({ completed: false })
    const runner = new CuratorSessionRunner({
      cwd: '/partner',
      protocolText: 'PROTOCOL',
      scaffoldDir: '/scaffold',
      open: async () => handle as never,
    })
    const reported: string[] = []
    const result = await runner.run(target, undefined, id => { reported.push(id) })
    assert.equal(result.completed, false)
    assert.deepEqual(reported, ['session-1'])
  })

  it('drop releases the open session, so the next run opens a fresh one', async () => {
    let disposed = 0
    let opened = 0
    const runner = new CuratorSessionRunner({
      cwd: '/partner',
      protocolText: 'PROTOCOL',
      scaffoldDir: '/scaffold',
      open: async () => {
        opened += 1
        const handle = fakeHandle()
        handle.dispose = async () => { disposed += 1 }
        return handle as never
      },
    })
    await runner.run(target)
    await runner.drop()
    await runner.run(target)
    assert.equal(disposed, 1)
    assert.equal(opened, 2)
  })

  it('reports incomplete turns and errors', async () => {
    const handle = fakeHandle({ completed: false })
    const runner = new CuratorSessionRunner({
      cwd: '/p',
      protocolText: 'P',
      scaffoldDir: '/s',
      open: async () => handle as never,
    })
    const result = await runner.run(target)
    assert.equal(result.completed, false)
    assert.ok(typeof result.error === 'string')
  })

  it('surfaces open failures instead of throwing', async () => {
    const runner = new CuratorSessionRunner({
      cwd: '/p',
      protocolText: 'P',
      scaffoldDir: '/s',
      open: async () => {
        throw new Error('no executor')
      },
    })
    const result = await runner.run(target)
    assert.deepEqual(result, { completed: false, error: 'no executor' })
  })

  it('drops the handle on dispose so the next turn reopens', async () => {
    let opens = 0
    const runner = new CuratorSessionRunner({
      cwd: '/p',
      protocolText: 'P',
      scaffoldDir: '/s',
      open: async () => {
        opens += 1
        return fakeHandle() as never
      },
    })
    await runner.run(target)
    await runner.drop()
    await runner.run(target)
    assert.equal(opens, 2)
  })

  it('resumes the session recorded in the ledger instead of opening a fresh one', async () => {
    const opens: CuratorOpenOptions[] = []
    const runner = new CuratorSessionRunner({
      cwd: '/p',
      protocolText: 'P',
      scaffoldDir: '/s',
      open: async options => {
        opens.push(options)
        return fakeHandle() as never
      },
    })
    await runner.run(target, 'session-saved')
    // On resume, hand the ledger's session id to the executor; if it cannot resume, it creates a new one.
    assert.equal(opens[0]?.sessionId, 'session-saved')
  })

  it('waits for the idle first turn before sending the brief', async () => {
    // A transient session does not accept further turns until its first (idle-wake) turn ends;
    // not waiting raises "agent handle not created yet".
    let releaseFirst!: () => void
    const handle = {
      ...fakeHandle(),
      firstTurn: new Promise<void>(resolve => { releaseFirst = resolve }).then(() => ({ completed: true, texts: [] as string[] })),
    }
    const runner = new CuratorSessionRunner({
      cwd: '/p',
      protocolText: 'P',
      scaffoldDir: '/s',
      open: async () => handle as never,
    })

    const pending = runner.run(target)
    await new Promise(resolve => setTimeout(resolve, 20))
    assert.equal(handle.sent.length, 0, 'the brief must not be sent while the first turn is still running')

    releaseFirst()
    assert.equal((await pending).completed, true)
    assert.equal(handle.sent.length, 1)
  })

  it('reports SESSION_LIVE when the saved session is still owned by another process', async () => {
    // The resumed session is still alive: the first turn ends with SESSION_LIVE, and the caller
    // must clear the ledger's session id based on that.
    const handle = {
      ...fakeHandle(),
      firstTurn: Promise.resolve({ completed: false, kind: 'error', texts: [] as string[] }),
      getState: () => ({ errorCode: 'SESSION_LIVE', error: 'already owned' }),
    }
    let disposed = 0
    const runner = new CuratorSessionRunner({
      cwd: '/p',
      protocolText: 'P',
      scaffoldDir: '/s',
      open: async () => ({ ...handle, dispose: async () => { disposed += 1 } }) as never,
    })
    const result = await runner.run(target, 'session-saved')
    assert.equal(result.completed, false)
    assert.equal(result.code, 'SESSION_LIVE')
    assert.equal(disposed, 1)
    assert.equal(handle.sent.length, 0)
  })
})
