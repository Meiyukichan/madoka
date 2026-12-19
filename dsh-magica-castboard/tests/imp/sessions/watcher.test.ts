/**
 * Session discovery unit tests: only collect our own issues, do not recompute when revision is
 * unchanged, and old sessions disappear on rebuild.
 */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, it } from 'node:test'
import assert from 'node:assert/strict'

import { readLinkTable } from '../../../src/host/imp/sessions/link.ts'
import { SessionRegistry } from '../../../src/host/imp/sessions/registry.ts'
import { LinkWatcher, RESOLVED_POLL_MS, UNRESOLVED_POLL_MS } from '../../../src/host/imp/sessions/watcher.ts'
import type { LinkTable } from '../../../src/host/imp/sessions/link.ts'

let root: string

function registry(): SessionRegistry {
  const apps = new Map([['app-1', { appId: 'app-1', templateId: 't-1' }]])
  return new SessionRegistry({
    apps: { get: (id: string) => apps.get(id) as never },
    templates: { get: () => ({ label: 'qq' }) as never },
    tracks: {
      trackOfIssue: (issueId: string) => (issueId.startsWith('our-') ? { appId: 'app-1', track: { trackId: `track-${issueId}` } } : undefined),
    } as never,
  })
}

function table(revision: number, links: Record<string, { assigneeSessionId?: string }>): LinkTable {
  return { revision, links }
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'imp-sessions-'))
})

afterEach(() => {
  rmSync(root, { recursive: true, force: true })
})

describe('readLinkTable', () => {
  it('reads revision and links', () => {
    const file = join(root, 'link.json')
    writeFileSync(file, JSON.stringify({ revision: 7, links: { 'our-1': { assigneeSessionId: 's1' } } }), 'utf8')
    const parsed = readLinkTable(file)
    assert.equal(parsed?.revision, 7)
    assert.equal(parsed?.links['our-1']?.assigneeSessionId, 's1')
  })

  it('returns undefined for missing or broken files', () => {
    assert.equal(readLinkTable(join(root, 'nope.json')), undefined)
    const file = join(root, 'bad.json')
    writeFileSync(file, '{ nope', 'utf8')
    assert.equal(readLinkTable(file), undefined)
  })
})

describe('SessionRegistry', () => {
  it('keeps only our issues and maps both directions', () => {
    const reg = registry()
    const count = reg.rebuild(table(1, {
      'our-1': { assigneeSessionId: 's1' },
      'foreign-1': { assigneeSessionId: 's2' },
      'our-2': {},
    }))
    assert.equal(count, 1)
    assert.equal(reg.resolve('s1')?.appId, 'app-1')
    assert.equal(reg.resolve('s1')?.label, 'qq')
    assert.equal(reg.resolve('s2'), undefined)
    assert.equal(reg.sessionOf('our-1'), 's1')
    assert.equal(reg.isOurs('s1'), true)
  })

  it('drops stale sessions on rebuild', () => {
    const reg = registry()
    reg.rebuild(table(1, { 'our-1': { assigneeSessionId: 's1' } }))
    reg.rebuild(table(2, { 'our-1': { assigneeSessionId: 's9' } }))
    assert.equal(reg.resolve('s1'), undefined)
    assert.equal(reg.resolve('s9')?.issueId, 'our-1')
  })

  it('skips issues whose app or template vanished', () => {
    const reg = new SessionRegistry({
      apps: { get: () => undefined },
      templates: { get: () => undefined },
      tracks: { trackOfIssue: () => ({ appId: 'x', track: { trackId: 't' } }) } as never,
    })
    assert.equal(reg.rebuild(table(1, { 'our-1': { assigneeSessionId: 's1' } })), 0)
  })
})

describe('LinkWatcher', () => {
  function watcher(current: LinkTable | undefined, ids: string[] = ['our-1']) {
    const reg = registry()
    const logged: string[] = []
    const w = new LinkWatcher({
      file: 'ignored',
      registry: reg,
      issueIds: () => ids,
      read: () => current,
      log: (_level, event) => { logged.push(event) },
      setTimer: () => 0,
      clearTimer: () => undefined,
    })
    return { w, registry: reg, logged }
  }

  it('rebuilds on a new revision and reports progress', () => {
    const { w, registry } = watcher(table(1, { 'our-1': { assigneeSessionId: 's1' } }))
    const summary = w.poll()
    assert.equal(summary.changed, true)
    assert.equal(summary.resolved, 1)
    assert.equal(summary.unresolved, 0)
    assert.equal(summary.nextDelayMs, RESOLVED_POLL_MS)
    assert.equal(registry.resolve('s1')?.issueId, 'our-1')
  })

  it('skips the rebuild when revision is unchanged', () => {
    const current = table(1, { 'our-1': { assigneeSessionId: 's1' } })
    const { w } = watcher(current)
    assert.equal(w.poll().changed, true)
    assert.equal(w.poll().changed, false)
  })

  it('polls fast while an issue is unresolved', () => {
    const { w } = watcher(table(1, {}))
    const summary = w.poll()
    assert.equal(summary.unresolved, 1)
    assert.equal(summary.nextDelayMs, UNRESOLVED_POLL_MS)
  })

  it('keeps the old state when the table cannot be read', () => {
    const { w, registry } = watcher(undefined)
    const summary = w.poll()
    assert.equal(summary.changed, false)
    assert.equal(summary.nextDelayMs, UNRESOLVED_POLL_MS)
    assert.equal(registry.size, 0)
  })
})
