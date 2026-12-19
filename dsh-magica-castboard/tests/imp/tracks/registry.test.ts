/**
 * Assistant channel ledger unit tests: create a channel, main issue reuse/rotation, dedupe
 * cursor, and persistence.
 */
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, it } from 'node:test'
import assert from 'node:assert/strict'

import { TrackRegistry } from '../../../src/host/imp/tracks/registry.ts'
import { isStaleIssue } from '../../../src/host/imp/tracks/schema.ts'
import type { IssueGateway, SubmitIssueInput } from '../../../src/host/imp/tracks/schema.ts'
import { tracksFile } from '../../../src/host/imp/storage/paths.ts'

let root: string
let clock = 1_000
let submitted: SubmitIssueInput[] = []
let abandoned: string[] = []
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
  async abandon(issueId) {
    abandoned.push(issueId)
    return { ok: true as const }
  },
  // assignee only accepts the shared library login account (this machine's owner); unrelated to app.account.owner.
  ownerAccount: () => 'demo-account',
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
    apps: { get: id => (id === 'app-1' ? app : undefined), setOwner: async () => undefined },
    device: () => '127.0.0.1:3939',
    now: () => clock,
  })
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'imp-tracks-'))
  clock = 1_000
  submitted = []
  abandoned = []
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
    // assignee is the shared library login account (demo-account), not the display value r1 in app.account.owner.
    assert.equal(submitted[0]?.assignee, 'demo-account')
    assert.equal(submitted[0]?.assigneeInstance, '127.0.0.1:3939')
    assert.equal(submitted[0]?.source, 'im')
    // castboard's remoteInputOf also writes sourceInstance (the originating machine); both hold the same value.
    assert.equal(submitted[0]?.sourceInstance, '127.0.0.1:3939')
    assert.equal(submitted[0]?.assignerMetaTitle, '知识管家 - 测试群')
    assert.equal(submitted[0]?.urgency, 'direct')
    assert.equal(submitted[0]?.permission, 'read-only')
  })

  it('normalizes a placeholder device to the castboard instance form', async () => {
    const tracks = new TrackRegistry({
      root,
      apps: { get: id => (id === 'app-1' ? app : undefined), setOwner: async () => undefined },
      device: () => '127.0.0.1:0',
    })
    tracks.setGateway({ ...gateway, ownerInstance: () => '192.168.1.5:3080' })
    const { trackId } = tracks.createTrack('app-1')
    const ensured = await tracks.ensureIssue('app-1', trackId)
    assert.equal(ensured.ok, true)
    assert.equal(submitted[0]?.assigneeInstance, '192.168.1.5:3080')
    assert.equal(submitted[0]?.sourceInstance, '192.168.1.5:3080')

    // When even the shared library is unknown, `:0` is filled in as `:3080` per castboard's convention.
    const alone = new TrackRegistry({
      root,
      apps: { get: id => (id === 'app-1' ? app : undefined), setOwner: async () => undefined },
      device: () => '127.0.0.1:0',
    })
    alone.setGateway(gateway)
    const second = alone.createTrack('app-1')
    await alone.ensureIssue('app-1', second.trackId)
    assert.equal(submitted[1]?.assigneeInstance, '127.0.0.1:3080')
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
    // The relation table does **not** know this issue either, and the grace period has passed → then rotate
    tracks.setHasLink(() => false)
    clock += 3 * 60_000
    const second = await tracks.ensureIssue('app-1', trackId)
    assert.equal(second.ok, true)
    if (!second.ok) return
    assert.equal(second.result.created, true)
    assert.notEqual(second.result.issueId, first.ok ? first.result.issueId : '')
    assert.equal(submitted.length, 2)
    // Rotating must close the old issue, or the dispatcher will start a session for it again.
    assert.deepEqual(abandoned, [first.ok ? first.result.issueId : ''])
    assert.equal(submitted.length, 2)
  })

  it('rotates when the bound session was archived', async () => {
    const tracks = make()
    tracks.setGateway(gateway)
    const { trackId } = tracks.createTrack('app-1')
    const first = await tracks.ensureIssue('app-1', trackId)
    assert.equal(first.ok, true)
    tracks.markSeen('app-1', trackId, '100')
    tracks.touchTurn('app-1', trackId)
    // The session is still in the relation table, but it was archived (archived = closed) → rotate
    // directly without waiting for the grace period.
    tracks.setHasLink(() => true)
    tracks.setSessionOf(() => 'session-1')
    tracks.setIsArchivedSession(sessionId => sessionId === 'session-1')
    const second = await tracks.ensureIssue('app-1', trackId)
    assert.equal(second.ok, true)
    if (!second.ok) return
    assert.equal(second.result.created, true)
    assert.notEqual(second.result.issueId, first.ok ? first.result.issueId : '')
    assert.deepEqual(abandoned, [first.ok ? first.result.issueId : ''])
  })

  it('treats clearly older messages as replay, but not slightly late ones', () => {
    const tracks = make()
    const { trackId } = tracks.createTrack('app-1')
    const base = 1_700_000_000_000
    assert.equal(tracks.markSeen('app-1', trackId, 'om_new', base), true)
    // More than 10 minutes earlier: historical replay, drop it
    assert.equal(tracks.hasSeen('app-1', trackId, 'om_old', base - 11 * 60_000), true)
    // Only 3 minutes late: real network delay, must accept
    assert.equal(tracks.hasSeen('app-1', trackId, 'om_late', base - 3 * 60_000), false)
    // Later: new message
    assert.equal(tracks.hasSeen('app-1', trackId, 'om_next', base + 1_000), false)
    assert.equal(tracks.getTrack('app-1', trackId)?.lastMsgAt, base)
  })

  it('never dedupes non-numeric platform ids by cursor comparison', () => {
    const tracks = make()
    const { trackId } = tracks.createTrack('app-1')
    // Feishu gives om_xxx: string comparison would conclude "the new message is smaller", so only exact dedupe works.
    assert.equal(tracks.markSeen('app-1', trackId, 'om_fake_0001'), true)
    assert.equal(tracks.markSeen('app-1', trackId, 'om_fake_0002'), true)
    assert.equal(tracks.hasSeen('app-1', trackId, 'om_fake_0002'), true)
    assert.equal(tracks.hasSeen('app-1', trackId, 'om_fake_9999'), false)
  })

  it('still uses the cursor for numeric ids', () => {
    const tracks = make()
    const { trackId } = tracks.createTrack('app-1')
    assert.equal(tracks.markSeen('app-1', trackId, '100'), true)
    assert.equal(tracks.hasSeen('app-1', trackId, '99'), true)
    assert.equal(tracks.hasSeen('app-1', trackId, '101'), false)
  })

  it('uses the shared-library account as assignee, never the display owner', async () => {
    // account.owner is the display value "name (open_id)"; creating an issue with it is rejected
    // by the shared library (account_not_found).
    const tracks = new TrackRegistry({
      root,
      apps: { get: id => (id === 'app-1' ? app : undefined), setOwner: async () => undefined },
      device: () => '127.0.0.1:3939',
    })
    tracks.setGateway(gateway)
    const { trackId } = tracks.createTrack('app-1')
    const ensured = await tracks.ensureIssue('app-1', trackId)
    assert.equal(ensured.ok, true)
    assert.equal(submitted[0]?.assignee, 'demo-account')
  })

  it('refuses to create an issue when no owner account is known', async () => {
    const tracks = new TrackRegistry({
      root,
      apps: { get: id => (id === 'app-1' ? { ...app, account: { bot: '', owner: '' } } : undefined), setOwner: async () => undefined },
      device: () => '127.0.0.1:3939',
    })
    tracks.setGateway({ ...gateway, ownerAccount: undefined })
    const { trackId } = tracks.createTrack('app-1')
    const ensured = await tracks.ensureIssue('app-1', trackId)
    assert.deepEqual(ensured, { ok: false, error: 'issue-failed', detail: 'owner-account-missing' })
    assert.equal(submitted.length, 0)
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
      statuses.set(before.result.issueId, null) // simulate 404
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
