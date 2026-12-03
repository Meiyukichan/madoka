import { afterEach, beforeEach, describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { SessionStore, sessionKey } from '../src/store/sessions.ts'
import { sessionsFile } from '../src/store/paths.ts'

let root: string

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'lark-sessions-'))
})

afterEach(() => {
  rmSync(root, { recursive: true, force: true })
})

describe('SessionStore', () => {
  it('starts empty and loads persisted chats', async () => {
    const store = new SessionStore(root)
    await store.ready()
    assert.deepEqual(store.list(), [])

    store.upsert({ appId: 'cli_a', chatId: 'oc_1', chatType: 'p2p', label: 'snow', impAppId: 'app-1', impTrackId: 'track-1' })
    const reopened = new SessionStore(root)
    await reopened.ready()
    assert.equal(reopened.get({ appId: 'cli_a', chatId: 'oc_1' })?.impTrackId, 'track-1')
  })

  it('keeps one active track per chat and marks retired', async () => {
    const store = new SessionStore(root)
    await store.ready()
    store.upsert({ appId: 'cli_a', chatId: 'oc_1', chatType: 'group', label: '群', impAppId: 'app-1', impTrackId: 'track-1' })
    store.upsert({ appId: 'cli_a', chatId: 'oc_1', chatType: 'group', label: '群', impAppId: 'app-1', impTrackId: 'track-2' })
    assert.equal(store.get({ appId: 'cli_a', chatId: 'oc_1' })?.impTrackId, 'track-2')
    store.retire({ appId: 'cli_a', chatId: 'oc_1' })
    assert.equal(store.get({ appId: 'cli_a', chatId: 'oc_1' })?.retired, true)
  })

  it('looks up by imp track id and lists by app', async () => {
    const store = new SessionStore(root)
    await store.ready()
    store.upsert({ appId: 'cli_a', chatId: 'oc_1', chatType: 'p2p', label: 'a', impAppId: 'app-1', impTrackId: 'track-1' })
    store.upsert({ appId: 'cli_b', chatId: 'oc_2', chatType: 'group', label: 'b', impAppId: 'app-2', impTrackId: 'track-2' })
    assert.equal(store.byTrack('track-2')?.chatId, 'oc_2')
    assert.equal(store.list('cli_a').length, 1)
  })

  it('records issue binding with a bounded recent list', async () => {
    const store = new SessionStore(root)
    await store.ready()
    store.upsert({ appId: 'cli_a', chatId: 'oc_1', chatType: 'p2p', label: 'a', impAppId: 'app-1', impTrackId: 'track-1' })
    for (const issue of ['i1', 'i2', 'i3']) store.bindIssue({ appId: 'cli_a', chatId: 'oc_1' }, issue)
    const session = store.get({ appId: 'cli_a', chatId: 'oc_1' })
    assert.equal(session?.currentIssueId, 'i3')
    assert.deepEqual(session?.recentIssueIds, ['i2', 'i1'])
  })

  it('removes every chat binding of an app', async () => {
    const store = new SessionStore(root)
    await store.ready()
    store.upsert({ appId: 'cli_a', chatId: 'oc_1', chatType: 'p2p', label: 'a', impAppId: 'app-1', impTrackId: 'track-1' })
    store.upsert({ appId: 'cli_a', chatId: 'oc_2', chatType: 'group', label: 'a', impAppId: 'app-1', impTrackId: 'track-2' })
    store.upsert({ appId: 'cli_b', chatId: 'oc_3', chatType: 'p2p', label: 'b', impAppId: 'app-2', impTrackId: 'track-3' })
    assert.equal(store.removeApp('cli_a'), 2)
    assert.equal(store.list('cli_a').length, 0)
    assert.equal(store.list('cli_b').length, 1)
  })

  it('survives a corrupt file', async () => {
    mkdirSync(root, { recursive: true })
    writeFileSync(sessionsFile(root), '{not json', 'utf8')
    const store = new SessionStore(root)
    await store.ready()
    assert.deepEqual(store.list(), [])
    store.upsert({ appId: 'cli_a', chatId: 'oc_1', chatType: 'p2p', label: 'a', impAppId: 'a', impTrackId: 't' })
    assert.ok(readFileSync(sessionsFile(root), 'utf8').includes('oc_1'))
  })

  it('sessionKey is stable', () => {
    assert.equal(sessionKey({ appId: 'a', chatId: 'c' }), 'a/c')
  })
})
