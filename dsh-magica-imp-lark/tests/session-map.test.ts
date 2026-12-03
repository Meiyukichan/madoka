import { describe, it } from 'node:test'
import assert from 'node:assert/strict'

import { createSessionResolver } from '../src/imp/session-map.ts'

describe('createSessionResolver', () => {
  it('resolves track → issue → session', async () => {
    const resolve = createSessionResolver({
      issueOfTrack: trackId => (trackId === 'track-1' ? 'issue-1' : undefined),
      readLinks: () => ({ revision: 1, links: { 'issue-1': { assigneeSessionId: 's-1' } } }),
    })
    assert.deepEqual(await resolve('track-1'), { trackId: 'track-1', issueId: 'issue-1', sessionId: 's-1' })
  })

  it('returns undefined for unknown track, empty issue, or missing session', async () => {
    const resolve = createSessionResolver({
      issueOfTrack: trackId => ({ 't-empty': '', 't-no-session': 'issue-2' } as Record<string, string>)[trackId],
      readLinks: async () => ({ links: { 'issue-2': {} } }),
    })
    assert.equal(await resolve('nope'), undefined)
    assert.equal(await resolve('t-empty'), undefined)
    assert.equal(await resolve('t-no-session'), undefined)
  })
})
