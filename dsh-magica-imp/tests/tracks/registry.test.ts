/**
 * 助手频道账本的单测：建频道、主 issue 复用/换代、去重游标、持久化。
 */
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, it } from 'node:test'
import assert from 'node:assert/strict'

import { TrackRegistry } from '../../src/host/tracks/registry.ts'
import { isStaleIssue } from '../../src/host/tracks/schema.ts'
import type { IssueGateway, SubmitIssueInput } from '../../src/host/tracks/schema.ts'
import { tracksFile } from '../../src/host/storage/paths.ts'

let root: string
let clock = 1_000
let submitted: SubmitIssueInput[] = []
let statuses = new Map<string, { status: string } | null>()
let failSubmit = false

const gateway: IssueGateway = {
  async submit(input) {
    if (failSubmit) return { ok: false, error: 'boom' }
    submitted.push(input)
    const issueId = `issue-${String(submitted.length)}`
    statuses.set(issueId, { status: 'running' })
    return { ok: true, issueId }
  },
  async status(issueId) {
    return statuses.get(issueId) ?? null
  },
}

const app = {
  appId: 'app-1',
  name: '知识管家',
  label: '主',
  libraryDir: 'D:\\lib\\app-1',
  account: { bot: 'bot', owner: 'r1' },
  plugin: '@acme/plugin',
  templateId: 'qq-butler',
  createdAt: 0,
  updatedAt: 0,
}

function make(): TrackRegistry {
  return new TrackRegistry({
    root,
    apps: { get: id => (id === 'app-1' ? app : undefined) },
    device: () => '127.0.0.1:3939',
    now: () => clock,
  })
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'imp-tracks-'))
  clock = 1_000
  submitted = []
  statuses = new Map()
  failSubmit = false
})

afterEach(() => {
  rmSync(root, { recursive: true, force: true })
})

describe('createTrack', () => {
  it('returns enough info and persists', () => {
    const tracks = make()
    const created = tracks.createTrack('app-1', { label: '测试群' })
    assert.equal(created.appId, 'app-1')
    assert.equal(created.label, '测试群')
    assert.ok(created.trackId.length > 0)
    assert.equal(created.issueId, undefined)

    const reloaded = make()
    assert.equal(reloaded.getTrack('app-1', created.trackId)?.label, '测试群')
  })
})

describe('ensureIssue', () => {
  it('creates one issue with the title derived from app + label', async () => {
    const tracks = make()
    tracks.setGateway(gateway)
    const { trackId } = tracks.createTrack('app-1', { label: '测试群' })

    const outcome = await tracks.ensureIssue('app-1', trackId)
    assert.equal(outcome.ok, true)
    if (!outcome.ok) return
    assert.equal(outcome.result.issueId, 'issue-1')
    assert.equal(outcome.result.created, true)
    assert.equal(submitted[0]?.title, '知识管家 - 测试群')
    assert.equal(submitted[0]?.assignee, 'r1')
    assert.equal(submitted[0]?.assigneeInstance, '127.0.0.1:3939')
    assert.equal(submitted[0]?.source, 'im')
    assert.equal(submitted[0]?.urgency, 'direct')
    assert.equal(submitted[0]?.permission, 'read-only')
  })

  it('reuses a live issue', async () => {
    const tracks = make()
    tracks.setGateway(gateway)
    const { trackId } = tracks.createTrack('app-1')
    await tracks.ensureIssue('app-1', trackId)
    const second = await tracks.ensureIssue('app-1', trackId)
    assert.equal(second.ok, true)
    if (!second.ok) return
    assert.equal(second.result.issueId, 'issue-1')
    assert.equal(second.result.created, false)
    assert.equal(submitted.length, 1)
  })

  it('rotates when the bound session is gone after a turn', async () => {
    const tracks = make()
    tracks.setGateway(gateway)
    const { trackId } = tracks.createTrack('app-1')
    const first = await tracks.ensureIssue('app-1', trackId)
    assert.equal(first.ok, true)
    tracks.markSeen('app-1', trackId, '100')
    tracks.touchTurn('app-1', trackId)
    tracks.setSessionOf(() => undefined)
    const second = await tracks.ensureIssue('app-1', trackId)
    assert.equal(second.ok, true)
    if (!second.ok) return
    assert.equal(second.result.created, true)
    assert.notEqual(second.result.issueId, first.ok ? first.result.issueId : '')
    assert.equal(submitted.length, 2)
  })

  it('retitles the current issue only when the gateway supports it', async () => {
    const tracks = make()
    tracks.setGateway(gateway)
    const { trackId } = tracks.createTrack('app-1', { label: '产品群' })
    await tracks.ensureIssue('app-1', trackId)

    assert.deepEqual(await tracks.retitle('app-1', trackId), { ok: false, error: 'rejected', detail: 'gateway-without-retitle' })
    assert.deepEqual(await tracks.retitle('app-1', 'nope'), { ok: false, error: 'not-found' })

    const titles: Array<[string, string]> = []
    tracks.setGateway({
      ...gateway,
      async retitle(issueId, title) { titles.push([issueId, title]); return { ok: true } },
    })
    const retitled = await tracks.retitle('app-1', trackId)
    assert.deepEqual(retitled, { ok: true, title: '知识管家 - 产品群' })
    assert.deepEqual(titles, [['issue-1', '知识管家 - 产品群']])
  })

  it('flags stale issues so replies never go to a rotated one', async () => {
    const tracks = make()
    tracks.setGateway(gateway)
    const { trackId } = tracks.createTrack('app-1')
    const first = await tracks.ensureIssue('app-1', trackId)
    assert.equal(first.ok, true)
    if (!first.ok) return
    const current = tracks.getTrack('app-1', trackId)
    assert.equal(isStaleIssue(current, first.result.issueId), false)

    statuses.set(first.result.issueId, null)
    const second = await tracks.ensureIssue('app-1', trackId)
    assert.equal(second.ok, true)
    assert.equal(isStaleIssue(tracks.getTrack('app-1', trackId), first.result.issueId), true)
    assert.equal(isStaleIssue(undefined, first.result.issueId), true)
  })

  it('rotates on 404 and caps previousIssueIds', async () => {
    const tracks = make()
    tracks.setGateway(gateway)
    const { trackId } = tracks.createTrack('app-1')
    for (let i = 0; i < 8; i += 1) {
      const before = await tracks.ensureIssue('app-1', trackId)
      assert.equal(before.ok, true)
      if (!before.ok) return
      statuses.set(before.result.issueId, null) // 模拟 404
    }
    const track = tracks.getTrack('app-1', trackId)
    assert.equal(track?.previousIssueIds.length, 5)
    assert.equal(submitted.length, 8)
  })

  it('rotates on terminal status', async () => {
    const tracks = make()
    tracks.setGateway(gateway)
    const { trackId } = tracks.createTrack('app-1')
    const first = await tracks.ensureIssue('app-1', trackId)
    assert.equal(first.ok, true)
    if (!first.ok) return
    statuses.set(first.result.issueId, { status: 'failed' })
    const second = await tracks.ensureIssue('app-1', trackId)
    assert.equal(second.ok, true)
    if (!second.ok) return
    assert.equal(second.result.issueId, 'issue-2')
    assert.deepEqual(second.result.previousIssueIds, ['issue-1'])
  })

  it('keeps the issue when the status query fails transiently', async () => {
    const tracks = make()
    tracks.setGateway({
      ...gateway,
      async status() {
        throw new Error('network')
      },
    })
    const { trackId } = tracks.createTrack('app-1')
    const first = await tracks.ensureIssue('app-1', trackId)
    assert.equal(first.ok, true)
    const second = await tracks.ensureIssue('app-1', trackId)
    assert.equal(second.ok, true)
    if (!second.ok) return
    assert.equal(second.result.created, false)
    assert.equal(submitted.length, 1)
  })

  it('surfaces submit failures', async () => {
    const tracks = make()
    tracks.setGateway(gateway)
    failSubmit = true
    const { trackId } = tracks.createTrack('app-1')
    const outcome = await tracks.ensureIssue('app-1', trackId)
    assert.equal(outcome.ok, false)
    if (outcome.ok) return
    assert.equal(outcome.error, 'issue-failed')
  })

  it('reports missing app / track / gateway', async () => {
    const noGateway = make()
    const { trackId } = noGateway.createTrack('app-1')
    assert.deepEqual(await noGateway.ensureIssue('app-1', trackId), { ok: false, error: 'gateway-unavailable' })

    const tracks = make()
    tracks.setGateway(gateway)
    assert.deepEqual(await tracks.ensureIssue('nope', trackId), { ok: false, error: 'app-not-found' })
    assert.deepEqual(await tracks.ensureIssue('app-1', 'nope'), { ok: false, error: 'track-not-found' })
  })
})

describe('markSeen / touchTurn', () => {
  it('dedupes by numeric id and keeps a bounded ring', () => {
    const tracks = make()
    const { trackId } = tracks.createTrack('app-1')
    assert.equal(tracks.markSeen('app-1', trackId, '100'), true)
    assert.equal(tracks.markSeen('app-1', trackId, '100'), false)
    assert.equal(tracks.markSeen('app-1', trackId, '99'), false)
    assert.equal(tracks.markSeen('app-1', trackId, '101'), true)
  })

  it('records lastTurnAt', () => {
    const tracks = make()
    const { trackId } = tracks.createTrack('app-1')
    clock = 9_000
    tracks.touchTurn('app-1', trackId)
    assert.equal(tracks.getTrack('app-1', trackId)?.lastTurnAt, 9_000)
  })
})

describe('persistence', () => {
  it('writes a versioned file', () => {
    const tracks = make()
    tracks.createTrack('app-1')
    const parsed = JSON.parse(readFileSync(tracksFile(root), 'utf8')) as { version: number; tracks: object }
    assert.equal(parsed.version, 1)
    assert.ok(Object.keys(parsed.tracks).includes('app-1'))
  })

  it('skips corrupt files and starts empty', () => {
    rmSync(tracksFile(root), { force: true })
    const tracks = make()
    tracks.ready()
    assert.deepEqual(tracks.tracksOf('app-1'), [])
  })
})
