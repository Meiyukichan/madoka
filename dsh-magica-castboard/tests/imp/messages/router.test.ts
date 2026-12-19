/**
 * Unit tests for the message protocol: inbound only writes comments, outbound delivers per
 * label, tool arguments and rendering.
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, it } from 'node:test'
import assert from 'node:assert/strict'

import { MAX_COMMENT_CHARS, MessageRouter, composeBody, formatClock, splitBody } from '../../../src/host/imp/messages/router.ts'
import { ReminderTally } from '../../../src/host/imp/messages/reminder.ts'
import type { MessageGateway } from '../../../src/host/imp/messages/types.ts'
import { TrackRegistry } from '../../../src/host/imp/tracks/registry.ts'
import { buildImpResponseSpec, sessionIdOf } from '../../../src/host/imp/tools/imp-response.ts'

let root: string
let tracks: TrackRegistry
let router: MessageRouter
let comments: Array<{ issueId: string; body: string; role: string; authorType: string; commentId: string }> = []
let uploads: Array<{ issueId: string; commentId: string; path: string }> = []
let annotations: Array<{ commentId: string; tag: string; text: string }> = []
let failComment = false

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

const gateway: MessageGateway = {
  // The assignee for issue creation only accepts the shared library login account (this machine's owner).
  ownerAccount: () => 'demo-account',
  async submit() {
    return { ok: true, issueId: 'issue-1' }
  },
  async status() {
    return { status: 'running' }
  },
  async addComment(input) {
    if (failComment) return { ok: false, error: 'boom' }
    const commentId = input.commentId ?? `comment-${String(comments.length + 1)}`
    comments.push({ ...input, commentId })
    // Attachments arrive together with the comment: inside the gateway, "attach first, write
    // comment second" (same order as the castboard comment tool).
    for (const path of input.attachments ?? []) {
      uploads.push({ issueId: input.issueId, commentId, path })
    }
    return { ok: true, commentId }
  },
  async uploadAttachment(input) {
    uploads.push({ ...input })
    return { ok: true }
  },
}

function make(): { router: MessageRouter; trackId: string } {
  const appsOf = { get: (id: string) => (id === 'app-1' ? app : undefined) }
  const tracks = new TrackRegistry({
    root,
    apps: { ...appsOf, setOwner: async () => undefined },
    device: () => '127.0.0.1:3939',
  })
  tracks.setGateway(gateway)
  const trackId = tracks.createTrack('app-1', { label: '测试群' }).trackId
  const router = new MessageRouter({ apps: appsOf, tracks, maxAttachments: 3 })
  router.setGateway(gateway)
  router.setCommentAnnotator((commentId, annotation) => {
    const item = { commentId, tag: annotation.tag, text: annotation.text }
    annotations.push(item)
    return () => {
      const index = annotations.indexOf(item)
      if (index >= 0) annotations.splice(index, 1)
    }
  })
  return { router, trackId }
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'imp-messages-'))
  comments = []
  uploads = []
  annotations = []
  failComment = false
})

afterEach(() => {
  rmSync(root, { recursive: true, force: true })
})

const inbound = (trackId: string, extra: Record<string, unknown> = {}) => ({
  appId: 'app-1',
  trackId,
  author: { account: 'r1', displayName: '老板' },
  text: '在吗',
  at: Date.UTC(2026, 11, 2, 2, 20),
  ...extra,
})

describe('send', () => {
  it('writes one assigner comment and records the turn', async () => {
    const { router, trackId } = make()
    const result = await router.send(inbound(trackId))
    assert.equal(result.ok, true)
    if (!result.ok) return
    assert.equal(result.issueId, 'issue-1')
    assert.equal(comments.length, 1)
    assert.equal(comments[0]?.role, 'assigner')
    assert.equal(comments[0]?.authorType, 'agent')
    assert.ok(comments[0]?.body.startsWith('[r1 (老板) '))
  })

  it('reminds on the first user message and every tenth after it', async () => {
    const { router, trackId } = make()
    // Items 1, 11, 21… carry a reminder: a new conversation is told the rules immediately, then restated every 10 items.
    for (let index = 1; index <= 25; index += 1) {
      await router.send(inbound(trackId, { text: `第${String(index)}条`, msgId: `m${String(index)}` }))
    }
    assert.ok(comments.every(comment => !comment.body.includes('<reminder>')), '提醒不写进评论正文')
    const reminded = comments
      .map((comment, index) => (annotations.some(item => item.commentId === comment.commentId) ? index + 1 : 0))
      .filter(position => position > 0)
    assert.deepEqual(reminded, [1, 11, 21])
    assert.equal(annotations.length, 3)
    assert.ok(annotations.every(item => item.tag === 'reminder'))
    assert.ok(annotations.every(item => item.text.includes('Dispatch complex read-only investigation to a subagent')))
    assert.ok(annotations.every(item => item.text.includes('Dispatch a child issue for mixed read-write work')))
    assert.ok(annotations.every(item => item.text.includes('Answer the user only with imp_response')))
    assert.ok(annotations.every(item => item.text.includes('castboard_comment (add, assigner)')))
  })

  it('attaches integration-plugin annotations to the written comment and rolls them back on failure', async () => {
    const { router, trackId } = make()
    const tracks = (router as unknown as { tracks: TrackRegistry }).tracks
    tracks.setReminder('app-1', trackId, { every: 0 })
    const result = await router.send(inbound(trackId, {
      text: '新消息',
      msgId: 'ann-1',
      annotations: [{ tag: 'lark_history', text: 'Alice: 旧消息' }],
    }))
    assert.equal(result.ok, true)
    assert.equal(comments.length, 1)
    assert.ok(!(comments[0]?.body ?? '').includes('lark_history'))
    assert.equal(annotations.length, 1)
    assert.equal(annotations[0]?.tag, 'lark_history')
    assert.equal(annotations[0]?.commentId, comments[0]?.commentId)
    assert.equal(annotations[0]?.text, 'Alice: 旧消息')

    failComment = true
    const failed = await router.send(inbound(trackId, {
      text: '写失败',
      msgId: 'ann-2',
      annotations: [{ tag: 'lark_history', text: '不应残留' }],
    }))
    assert.equal(failed.ok, false)
    assert.equal(annotations.length, 1, '失败的写回滚了本次附注，保留前一条已成功评论的附注')
  })

  it('counts reminders per channel, not per assistant', async () => {
    const tally = new ReminderTally()
    assert.equal(tally.due('app-1/track-a', 5), true, '频道的第一条就带提醒')
    for (let index = 2; index <= 5; index += 1) assert.equal(tally.due('app-1/track-a', 5), false)
    // Another channel of the same assistant counts from 1 on its own, unaffected by the progress above.
    assert.equal(tally.due('app-1/track-b', 5), true)
    assert.equal(tally.countOf('app-1/track-b'), 1)
    assert.equal(tally.due('app-1/track-a', 5), true, 'track-a 的第 6 条')
    assert.equal(tally.countOf('app-1/track-a'), 6)
    // every: 0 disables it and does not advance the count.
    assert.equal(tally.due('app-1/track-a', 0), false)
    assert.equal(tally.countOf('app-1/track-a'), 6)
  })

  it('honours a per-channel cadence and text from the track record', async () => {
    const { router, trackId } = make()
    const tracks = (router as unknown as { tracks: TrackRegistry }).tracks
    tracks.setReminder('app-1', trackId, { every: 2, text: 'Custom nudge.' })
    assert.deepEqual(tracks.reminderOf('app-1', trackId), { every: 2, text: 'Custom nudge.' })

    await router.send(inbound(trackId, { text: '第一条', msgId: 'c1' }))
    assert.equal(annotations.length, 1)
    assert.equal(annotations[0]?.commentId, comments[0]?.commentId)
    assert.equal(annotations[0]?.text, 'Custom nudge.')
    assert.ok(!(comments[0]?.body ?? '').includes('<reminder>'))
    await router.send(inbound(trackId, { text: '第二条', msgId: 'c2' }))
    assert.equal(annotations.length, 1, '周期 2：第二条不挂附注')
    await router.send(inbound(trackId, { text: '第三条', msgId: 'c3' }))
    assert.equal(annotations.length, 2, '第三条又到点')
    assert.equal(annotations[1]?.commentId, comments[2]?.commentId)
  })

  it('turns the reminder off with every: 0', async () => {
    const { router, trackId } = make()
    const tracks = (router as unknown as { tracks: TrackRegistry }).tracks
    tracks.setReminder('app-1', trackId, { every: 0 })
    for (let index = 1; index <= 3; index += 1) {
      await router.send(inbound(trackId, { text: `第${String(index)}条`, msgId: `o${String(index)}` }))
      assert.ok(!(comments[index - 1]?.body ?? '').includes('<reminder>'), '关掉之后正文不带提醒')
    }
    assert.equal(annotations.length, 0, '关掉之后也不挂附注')
  })

  it('skips the reminder without touching the comment body when the host has no annotation face', async () => {
    const { router, trackId } = make()
    router.setCommentAnnotator(undefined)
    const result = await router.send(inbound(trackId, { text: '第一条', msgId: 'na1' }))
    assert.equal(result.ok, true)
    assert.ok(!(comments[0]?.body ?? '').includes('<reminder>'))
    assert.equal(annotations.length, 0)
  })

  it('undoes the pre-registered annotation when the comment write fails', async () => {
    const { router, trackId } = make()
    failComment = true
    const result = await router.send(inbound(trackId, { text: '写失败', msgId: 'fail-1' }))
    assert.equal(result.ok, false)
    assert.equal(annotations.length, 0)
  })

  it('dedupes by msgId', async () => {
    const { router, trackId } = make()
    const first = await router.send(inbound(trackId, { msgId: '100' }))
    const second = await router.send(inbound(trackId, { msgId: '100' }))
    assert.equal(first.ok, true)
    assert.equal(second.duplicate, true)
    assert.equal(comments.length, 1)
  })

  it('uploads attachments after the comment and collects failures', async () => {
    const { router, trackId } = make()
    const result = await router.send(inbound(trackId, {
      text: '',
      attachments: [
        { kind: 'image', name: 'a.png', path: 'C:\\tmp\\a.png' },
        { kind: 'link', url: 'https://example.com' },
      ],
    }))
    assert.equal(result.ok, true)
    assert.equal(uploads.length, 1)
    assert.equal(uploads[0]?.commentId, comments[0]?.commentId)
    assert.match(comments[0]?.body ?? '', /发送了 1 个附件/)
  })

  it('keeps a link-only message as a URL plus the playwright hint', async () => {
    const { router, trackId } = make()
    const result = await router.send(inbound(trackId, {
      text: '',
      attachments: [{ kind: 'link', url: 'https://example.com/a' }],
    }))
    assert.equal(result.ok, true)
    const body = comments[0]?.body ?? ''
    assert.match(body, /https:\/\/example\.com\/a/)
    assert.match(body, /playwright/)
    assert.equal(uploads.length, 0)
  })

  it('does not swallow a message whose ingest failed', async () => {
    const { router, trackId } = make()
    failComment = true
    const failed = await router.send(inbound(trackId, { msgId: '200' }))
    assert.equal(failed.ok, false)

    // The platform redelivers the same message: the previous round failed, so it must be retryable.
    failComment = false
    const retried = await router.send(inbound(trackId, { msgId: '200' }))
    assert.equal(retried.ok, true)
    assert.equal(retried.duplicate, undefined)
    assert.equal(comments.length, 1)

    const again = await router.send(inbound(trackId, { msgId: '200' }))
    assert.equal(again.duplicate, true)
    assert.equal(comments.length, 1)
  })

  it('rejects unknown track / too many attachments / missing gateway', async () => {
    const { router, trackId } = make()
    assert.deepEqual(await router.send(inbound('nope')), { ok: false, error: 'track-not-found' })

    const many = Array.from({ length: 4 }, () => ({ kind: 'file' as const, path: 'C:\\x' }))
    assert.deepEqual(await router.send(inbound(trackId, { attachments: many })), { ok: false, error: 'attachment-limited' })

    const bare = make().router
    bare.setGateway(undefined as unknown as MessageGateway)
    const result = await bare.send(inbound(trackId))
    assert.deepEqual(result, { ok: false, error: 'gateway-unavailable' })
  })

  it('reports comment failures', async () => {
    const { router, trackId } = make()
    failComment = true
    const result = await router.send(inbound(trackId))
    assert.equal(result.ok, false)
    if (result.ok) return
    assert.equal(result.error, 'comment-failed')
  })

  it('downloads attachments through the label downloader when no path is given', async () => {
    const { router, trackId } = make()
    const seen: string[] = []
    router.onDownload('测试群', async attachment => {
      seen.push(attachment.name ?? '?')
      return { path: 'D:\\tmp\\downloaded.png' }
    })
    const result = await router.send(inbound(trackId, {
      text: '看图',
      attachments: [{ kind: 'image', name: 'b.png', url: 'https://example.com/b.png' }],
    }))
    assert.equal(result.ok, true)
    assert.deepEqual(seen, ['b.png'])
    assert.equal(uploads[0]?.path, 'D:\\tmp\\downloaded.png')
    assert.equal(uploads[0]?.commentId, comments[0]?.commentId)
  })

  it('resolves the downloader by template label, not by track label', async () => {
    const { router, trackId } = make()
    router.setLabelOf(() => 'qq')
    router.onDownload('qq', async () => ({ path: 'D:\\tmp\\by-template.png' }))
    const result = await router.send(inbound(trackId, {
      text: '图',
      attachments: [{ kind: 'image', name: 'e.png', ref: 'k1' }],
    }))
    assert.equal(result.ok, true)
    assert.equal(uploads[0]?.path, 'D:\\tmp\\by-template.png')
  })

  it('warns when a downloader is missing or throws', async () => {
    const first = make()
    const missing = await first.router.send(inbound(first.trackId, {
      text: '图',
      attachments: [{ kind: 'image', name: 'c.png', url: 'https://example.com/c.png' }],
    }))
    assert.equal(missing.ok, true)
    assert.equal(uploads.length, 0)
    assert.match(missing.warnings?.[0] ?? '', /未注册下载器/)

    const second = make()
    second.router.onDownload('测试群', async () => { throw new Error('boom') })
    const failed = await second.router.send(inbound(second.trackId, {
      text: '图',
      attachments: [{ kind: 'file', name: 'd.pdf', url: 'https://example.com/d.pdf' }],
    }))
    assert.equal(failed.ok, true)
    assert.match(failed.warnings?.[0] ?? '', /附件下载失败/)
  })

  it('splits an over-long body into several comments', async () => {
    const { router, trackId } = make()
    const long = 'a'.repeat(MAX_COMMENT_CHARS + 500)
    const result = await router.send(inbound(trackId, { text: long }))
    assert.equal(result.ok, true)
    assert.equal(comments.length, 2)
    assert.equal(result.commentCount, 2)
    assert.equal([...comments[0]?.body ?? ''].length, MAX_COMMENT_CHARS)
    assert.equal(uploads.length, 0)
  })
})

describe('resolveSession', () => {
  it('returns whatever the injected resolver reports', () => {
    const { router } = make()
    const route = { label: 'lark', appId: 'app-1', trackId: 'track-1' }
    router.setSessionResolver(sessionId => (sessionId === 's-1' ? route : undefined))
    assert.deepEqual(router.resolveSession('s-1'), route)
    assert.equal(router.resolveSession('s-2'), undefined)
  })
})

describe('splitBody', () => {
  it('keeps everything and prefers newline cuts', () => {
    assert.deepEqual(splitBody(''), [])
    assert.deepEqual(splitBody('hi', 10), ['hi'])
    const body = `${'x'.repeat(8)}\n${'y'.repeat(8)}`
    assert.deepEqual(splitBody(body, 10), ['xxxxxxxx\n', 'yyyyyyyy'])
    const wide = '你'.repeat(25)
    const chunks = splitBody(wide, 10)
    assert.deepEqual(chunks.map(chunk => [...chunk].length), [10, 10, 5])
    assert.equal(chunks.join(''), wide)
  })
})

describe('onResponse', () => {
  it('delivers by label and reports missing handlers', async () => {
    const { router } = make()
    const delivered: string[] = []
    const off = router.onResponse('qq', message => {
      delivered.push(message.text)
      return { ok: true, deliveredTo: 'm1' }
    })

    assert.deepEqual(await router.deliverTo('qq', { text: 'hi' }), { ok: true, deliveredTo: 'm1' })
    assert.deepEqual(delivered, ['hi'])
    assert.deepEqual(await router.deliverTo('wecom', { text: 'hi' }), { ok: false, error: 'no-handler' })
    assert.deepEqual(await router.deliverTo('qq', { text: 'hi', silent: true }), { ok: true })

    off()
    assert.deepEqual(await router.deliverTo('qq', { text: 'hi' }), { ok: false, error: 'no-handler' })
  })

  it('refuses duplicate registration for one label', () => {
    const { router } = make()
    router.onResponse('qq', () => ({ ok: true }))
    assert.throws(() => router.onResponse('qq', () => ({ ok: true })))
  })
})

describe('body helpers', () => {
  it('formats the speaker and clock', () => {
    const body = composeBody({
      appId: 'a',
      trackId: 't',
      author: { account: 'r1', displayName: '老板' },
      text: '你好',
      at: new Date(2026, 11, 2, 9, 5).getTime(),
    }, 0)
    // The comment author field can only hold the bridge account, so the body carries
    // `id (Name)`: the id is the identity key, the name is display only.
    assert.equal(body, '[r1 (老板) 09:05] 你好')
    assert.equal(formatClock(new Date(2026, 0, 1, 7, 3).getTime()), '07:03')
  })
})

describe('imp_response tool', () => {
  it('exposes name, parameters and output render', () => {
    const tool = buildImpResponseSpec({ respond: async () => ({ ok: true }) })
    assert.equal(tool.name, 'imp_response')
    assert.ok(tool.description.includes('IMP conversation'))
    assert.equal((tool.parameters.text as { type: string }).type, 'string')
  })

  it('validates and forwards to the responder', async () => {
    const seen: string[] = []
    const tool = buildImpResponseSpec({
      respond: async (sessionId, message) => {
        seen.push(`${sessionId}:${message.text}`)
        return { ok: true, deliveredTo: 'm1' }
      },
    })
    assert.deepEqual(await tool.execute({ text: 'hi' }, { sessionId: 's1' }), { ok: true, deliveredTo: 'm1' })
    assert.deepEqual(seen, ['s1:hi'])

    const tooMany = Array.from({ length: 11 }, () => 'C:\\x')
    assert.deepEqual(await tool.execute({ text: 'hi', attachments: tooMany }, { sessionId: 's1' }), { ok: false, error: 'attachment-limited' })
  })

  it('renders receipts and failures', () => {
    const tool = buildImpResponseSpec({ respond: async () => ({ ok: true }) })
    assert.equal(tool.output.render({}, { ok: true, deliveredTo: 'm1' })[0]?.text, 'Sent to the user (receipt m1).')
    assert.equal(tool.output.render({}, { ok: false, error: 'no-handler' })[0]?.text, 'Send failed: no-handler')
  })

  it('extracts the session id from exec', () => {
    assert.equal(sessionIdOf({ sessionId: 's1' }), 's1')
    assert.equal(sessionIdOf({ agent: { session: { id: 's2' } } }), 's2')
    assert.equal(sessionIdOf({}), undefined)
  })
})
