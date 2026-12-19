/**
 * After a group name changes, all three titles must change with it.
 *
 * This used to be missed halfway: `retitle` only changed the shared library's issue title, while
 * what the user sees in the sidebar is the **session title** (pinned when the session is created
 * and never changes afterwards), so even though the group name changed, the sidebar still showed
 * the old one.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { TrackRegistry } from '../../../src/host/imp/tracks/registry.ts'

const roots: string[] = []

function make(options: { issueId?: string } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'imp-tracks-'))
  roots.push(root)
  const retitled: Array<{ issueId: string; title: string }> = []
  const renamed: Array<{ issueId: string; title: string }> = []
  const logs: string[] = []
  const tracks = new TrackRegistry({
    root,
    apps: {
      get: () => ({ appId: 'app-1', name: '助手', templateId: 'lark-assistant' }) as never,
      setOwner: async () => undefined,
    },
    device: () => '127.0.0.1:3080',
    now: () => 1,
    log: (_level, event) => { logs.push(event) },
  })
  tracks.setGateway({
    // Issue creation requires a shared library account, or ensureIssue rejects immediately
    // (missing `ownerAccount`).
    ownerAccount: () => 'demo-account',
    async submit() { return { ok: true, issueId: options.issueId ?? 'issue-1' } },
    async retitle(issueId: string, title: string) { retitled.push({ issueId, title }); return { ok: true } },
  } as never)
  tracks.setSessionOf(issueId => (issueId === 'issue-1' ? 'session-1' : undefined))
  tracks.setRenameSession((issueId, title) => { renamed.push({ issueId, title }) })
  return { tracks, retitled, renamed, logs }
}

test('改群名时 issue 标题与会话标题一起改', async () => {
  const { tracks, retitled, renamed } = make()
  const created = tracks.createTrack('app-1', { label: '旧群名' })
  // Create the issue first: `createTrack` only creates the channel; `ensureIssue` is what records issueId.
  await tracks.ensureIssue('app-1', created.trackId)
  tracks.relabel('app-1', created.trackId, '新群名')

  const result = await tracks.retitle('app-1', created.trackId)
  assert.equal(result.ok, true)
  assert.deepEqual(retitled, [{ issueId: 'issue-1', title: '助手 - 新群名' }])
  // The sidebar shows the session title, so it must be synced, or the user still sees the old group name.
  assert.deepEqual(renamed, [{ issueId: 'issue-1', title: '助手 - 新群名' }])
})

test('issue 标题改失败时不碰会话标题', async () => {
  const { tracks, renamed } = make()
  const created = tracks.createTrack('app-1', { label: '旧群名' })
  await tracks.ensureIssue('app-1', created.trackId)
  tracks.relabel('app-1', created.trackId, '新群名')
  tracks.setGateway({
    async submit() { return { ok: true, issueId: 'issue-1' } },
    async retitle() { return { ok: false, error: 'not-found' } },
  } as never)

  const result = await tracks.retitle('app-1', created.trackId)
  assert.equal(result.ok, false)
  assert.deepEqual(renamed, [])
})

test.after(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true })
})
