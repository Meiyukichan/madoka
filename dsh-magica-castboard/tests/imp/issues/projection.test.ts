/**
 * Unit tests for the issues.json projection + the interaction HTTP client.
 */
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, it } from 'node:test'
import assert from 'node:assert/strict'

import { IssueProjection } from '../../../src/host/imp/issues/projection.ts'
import { createHttpInteractionClient } from '../../../src/host/imp/interactions/client.ts'
import { ensureDir } from '../../../src/host/imp/storage/atomic.ts'
import { appDir } from '../../../src/host/imp/storage/paths.ts'

let root: string

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'imp-projection-'))
})

afterEach(() => {
  rmSync(root, { recursive: true, force: true })
})

describe('IssueProjection', () => {
  it('writes main issues with statuses', async () => {
    ensureDir(appDir(root, 'app-1'))
    const projection = new IssueProjection({
      root,
      apps: { list: () => [{ appId: 'app-1', name: 'B', label: 'L' }] as never },
      tracks: {
        tracksOf: () => [{ trackId: 't1', label: '群', issueId: 'i1', previousIssueIds: [], recentMsgIds: [], createdAt: 1, updatedAt: 2 }],
      },
      gateway: { status: async () => ({ status: 'running' }) },
      now: () => 42,
    })
    assert.equal(await projection.tick(), 1)
    const file = JSON.parse(readFileSync(join(appDir(root, 'app-1'), 'issues.json'), 'utf8')) as {
      version: number
      main: Array<{ issueId: string; status: string; trackId: string }>
    }
    assert.equal(file.version, 1)
    assert.deepEqual(file.main.map(item => item.issueId), ['i1'])
    assert.equal(file.main[0]?.status, 'running')
    assert.equal(file.main[0]?.trackId, 't1')
  })

  it('marks missing and unknown statuses', async () => {
    ensureDir(appDir(root, 'app-1'))
    let mode: 'missing' | 'throw' = 'missing'
    const projection = new IssueProjection({
      root,
      apps: { list: () => [{ appId: 'app-1' }] as never },
      tracks: { tracksOf: () => [{ trackId: 't1', label: 'x', issueId: 'i1', previousIssueIds: [], recentMsgIds: [], createdAt: 0, updatedAt: 0 }] },
      gateway: {
        status: async () => {
          if (mode === 'throw') throw new Error('net')
          return null
        },
      },
    })
    await projection.tick()
    let file = JSON.parse(readFileSync(join(appDir(root, 'app-1'), 'issues.json'), 'utf8')) as { main: Array<{ status: string }> }
    assert.equal(file.main[0]?.status, 'missing')

    mode = 'throw'
    await projection.tick()
    file = JSON.parse(readFileSync(join(appDir(root, 'app-1'), 'issues.json'), 'utf8')) as { main: Array<{ status: string }> }
    assert.equal(file.main[0]?.status, 'unknown')
  })

  it('includes children when the gateway provides them and caps the list', async () => {
    ensureDir(appDir(root, 'app-1'))
    const children = Array.from({ length: 60 }, (_, index) => ({
      issueId: `c${String(index)}`,
      title: 'child',
      status: 'running',
    }))
    const projection = new IssueProjection({
      root,
      apps: { list: () => [{ appId: 'app-1' }] as never },
      tracks: { tracksOf: () => [{ trackId: 't1', label: 'x', issueId: 'i1', previousIssueIds: [], recentMsgIds: [], createdAt: 0, updatedAt: 0 }] },
      gateway: { status: async () => ({ status: 'running' }), children: async () => children },
      maxChildren: 10,
    })
    await projection.tick()
    const file = JSON.parse(readFileSync(join(appDir(root, 'app-1'), 'issues.json'), 'utf8')) as { children: unknown[] }
    assert.equal(file.children.length, 10)
  })

  it('skips apps without tracks', async () => {
    const projection = new IssueProjection({
      root,
      apps: { list: () => [{ appId: 'app-1' }] as never },
      tracks: { tracksOf: () => [] },
      gateway: { status: async () => null },
    })
    assert.equal(await projection.tick(), 0)
  })
})

describe('createHttpInteractionClient', () => {
  it('parses the interaction list and posts answers', async () => {
    const calls: Array<{ url: string; init?: RequestInit }> = []
    const fetchImpl = (async (url: string | URL, init?: RequestInit) => {
      calls.push({ url: String(url), init })
      if (String(url).endsWith('/magica/interactions')) {
        return new Response(JSON.stringify({
          interactions: [
            { kind: 'question', id: 'q1', sessionId: 's1', since: 1, questions: [] },
            { kind: 'approval', id: 'a1', sessionId: 's1', since: 2, toolName: 'shell' },
            { bad: true },
          ],
        }), { status: 200 })
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 })
    }) as unknown as typeof fetch

    const client = createHttpInteractionClient({ baseUrl: 'http://127.0.0.1:3080/', fetchImpl })
    const list = await client.list()
    assert.deepEqual(list.map(item => item.id), ['q1', 'a1'])

    await client.answerApproval('a1', true, 'ok')
    await client.answerQuestion('q1', 'yes', ['A'])
    await client.cancelQuestion('q1')

    const urls = calls.map(call => new URL(call.url).pathname)
    assert.deepEqual(urls, [
      '/magica/interactions',
      '/magica/interactions/approval/answer',
      '/magica/interactions/question/answer',
      '/magica/interactions/question/cancel',
    ])
  })

  it('throws on non-2xx', async () => {
    const fetchImpl = (async () => new Response('nope', { status: 500 })) as unknown as typeof fetch
    const client = createHttpInteractionClient({ baseUrl: 'http://x', fetchImpl })
    await assert.rejects(() => client.list())
  })
})
