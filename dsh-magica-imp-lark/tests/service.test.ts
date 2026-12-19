import { afterEach, describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { LarkService, type ImpFace } from '../src/service.ts'
import { SessionStore } from '../src/store/sessions.ts'
import type { LarkInboundMessage } from '../src/lark/normalize.ts'

let roots: string[] = []
afterEach(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true })
  roots = []
})

/**
 * Fake imp: stubs out the methods the contract does not use here; tests only cover the ones they care about.
 *
 * The contract (`ImpService`) is the full capability surface, so the stub must be complete — that is the whole value of the SDK: a missing method
 * in the integrator fails at compile time instead of surfacing as a missing capability at runtime.
 */
function fakeApps(): ImpFace['apps'] {
  return {
    async create() {
      return { ok: true, app: { appId: 'app-1' } }
    },
    list: () => [],
    get: () => undefined,
    byName: () => undefined,
    onChange: () => () => undefined,
  }
}

function fakeTracks(label = 'lark'): ImpFace['tracks'] {
  return {
    createTrack(_appId, input) {
      return { trackId: `track-${input.label ?? label}` }
    },
    relabel() {},
    async retitle() {
      return { ok: true }
    },
    getTrack() {
      return undefined
    },
    tracksOf: () => [],
    trackOfIssue: () => undefined,
    allIssueIds: () => [],
    hasSeen: () => false,
    markSeen: () => false,
    touchTurn() {},
    removeApp() {},
  }
}

function fakeImp(overrides: Partial<ImpFace> = {}) {
  const sends: unknown[] = []
  const deliverers = new Map<string, (message: { text: string; attachments?: readonly string[] }, route?: { label: string; appId: string; trackId: string }) => Promise<{ ok: boolean; deliveredTo?: string; error?: string }> | { ok: boolean; deliveredTo?: string; error?: string }>()
  const imp: ImpFace = {
    apps: fakeApps(),
    tracks: fakeTracks(),
    messages: {
      async send(input) {
        sends.push(input)
        return { ok: true }
      },
      onResponse(label, deliver) {
        deliverers.set(label, deliver)
        return () => { deliverers.delete(label) }
      },
    },
    ...overrides,
  }
  return { imp, sends, deliverers }
}

function message(overrides: Partial<LarkInboundMessage> = {}): LarkInboundMessage {
  return {
    kind: 'message',
    chatId: 'oc_1',
    chatType: 'p2p',
    messageId: 'om_1',
    messageType: 'text',
    senderId: 'ou_u',
    senderName: 'snow',
    text: '你好',
    attachments: [],
    mentions: [],
    ...overrides,
  }
}

describe('LarkService', () => {
  it('writes the per-chat-type reminder cadence when it creates a track', async () => {
    const root = mkdtempSync(join(tmpdir(), 'lark-svc-'))
    roots.push(root)
    const written: Array<{ appId: string; trackId: string; every?: number; text?: string }> = []
    const tracks = Object.assign({}, fakeTracks(), {
      setReminder(appId: string, trackId: string, value: { every?: number; text?: string }) {
        written.push({ appId, trackId, ...value })
      },
    })
    const { imp } = fakeImp({ tracks: tracks as never })
    const service = new LarkService({
      appId: 'cli_a',
      botName: 'DSH',
      templateId: 'lark-assistant',
      label: 'lark',
      imp,
      sessions: new SessionStore(root),
      outbound: { sendText: async () => ['om_out'] } as never,
      attachments: async () => ({ path: '/tmp/a' }),
      allowlistAcknowledged: () => true,
      // Group messages are dense: remind every 20; direct messages every 10.
      reminder: chatType => ({ every: chatType === 'p2p' ? 10 : 20, text: 'nudge' }),
    })
    await service.ingest(message({ chatType: 'group', chatId: 'oc_group' }))
    assert.equal(written.length, 1)
    assert.equal(written[0]?.every, 20)
    assert.equal(written[0]?.text, 'nudge')
    await service.ingest(message({ chatType: 'p2p', chatId: 'oc_p2p', messageId: 'om_2' }))
    assert.equal(written[1]?.every, 10)
  })

  it('attaches fetched group history once to the first new group message', async () => {
    const root = mkdtempSync(join(tmpdir(), 'lark-svc-'))
    roots.push(root)
    const { imp, sends } = fakeImp()
    const service = new LarkService({
      appId: 'cli_a',
      botName: 'DSH',
      templateId: 'lark-assistant',
      label: 'lark',
      imp,
      sessions: new SessionStore(root),
      outbound: { sendText: async () => ['om_out'] } as never,
      attachments: async () => ({ path: '/tmp/a' }),
      allowlistAcknowledged: () => true,
      chatMembers: async () => new Map([['u_old', 'Alice']]),
    })
    await service.rememberGroupHistory('oc_group', [
      message({ chatId: 'oc_group', chatType: 'group', messageId: 'old-1', senderId: 'u_old', senderName: undefined, text: '之前说过', at: 1_000 }),
    ])
    await service.ingest(message({ chatId: 'oc_group', chatType: 'group', messageId: 'new-1', text: '刚进群后的第一句', at: 5_000 }))
    assert.equal(sends.length, 1)
    const first = sends[0] as { annotations?: readonly { tag: string; text: string }[]; msgId?: string }
    assert.equal(first.msgId, 'new-1')
    assert.equal(first.annotations?.length, 1)
    assert.equal(first.annotations?.[0]?.tag, 'lark_history')
    assert.match(first.annotations?.[0]?.text ?? '', /Alice: 之前说过/)

    await service.ingest(message({ chatId: 'oc_group', chatType: 'group', messageId: 'new-2', text: '第二句', at: 6_000 }))
    assert.equal(sends.length, 2)
    assert.equal((sends[1] as { annotations?: unknown }).annotations, undefined, '历史只注入一次')
  })

  it('retires the group binding and drops pending history when the bot is removed', async () => {
    const root = mkdtempSync(join(tmpdir(), 'lark-svc-'))
    roots.push(root)
    const { imp, sends } = fakeImp()
    const sessions = new SessionStore(root)
    const service = new LarkService({
      appId: 'cli_a',
      botName: 'DSH',
      templateId: 'lark-assistant',
      label: 'lark',
      imp,
      sessions,
      outbound: { sendText: async () => ['om_out'] } as never,
      attachments: async () => ({ path: '/tmp/a' }),
      allowlistAcknowledged: () => true,
    })
    await service.ingest(message({ chatId: 'oc_group', chatType: 'group', messageId: 'old-1', text: '旧群第一句', at: 1_000 }))
    assert.equal(sessions.get({ appId: 'cli_a', chatId: 'oc_group' })?.retired, false)

    await service.rememberGroupHistory('oc_group', [
      message({ chatId: 'oc_group', chatType: 'group', messageId: 'before-1', text: '进群前历史', at: 2_000 }),
    ])
    await service.handleBotRemoved('oc_group')
    assert.equal(sessions.get({ appId: 'cli_a', chatId: 'oc_group' })?.retired, true)

    // Re-adding the bot starts a fresh binding; the pending pre-removal history must not leak into it.
    await service.ingest(message({ chatId: 'oc_group', chatType: 'group', messageId: 'new-1', text: '重新进群后的第一句', at: 5_000 }))
    assert.equal(sessions.get({ appId: 'cli_a', chatId: 'oc_group' })?.retired, false)
    assert.equal(sends.length, 2)
    assert.equal((sends[1] as { annotations?: unknown }).annotations, undefined)
  })

  it('does not attach group history to the primed history messages themselves', async () => {
    const root = mkdtempSync(join(tmpdir(), 'lark-svc-'))
    roots.push(root)
    const { imp, sends } = fakeImp()
    const service = new LarkService({
      appId: 'cli_a',
      botName: 'DSH',
      templateId: 'lark-assistant',
      label: 'lark',
      imp,
      sessions: new SessionStore(root),
      outbound: { sendText: async () => ['om_out'] } as never,
      attachments: async () => ({ path: '/tmp/a' }),
      allowlistAcknowledged: () => true,
    })
    const old = message({ chatId: 'oc_group', chatType: 'group', messageId: 'old-1', text: '旧消息', at: 1_000 })
    await service.rememberGroupHistory('oc_group', [old])
    await service.ingest(old)
    assert.equal((sends[0] as { annotations?: unknown }).annotations, undefined)
    await service.ingest(message({ chatId: 'oc_group', chatType: 'group', messageId: 'new-1', text: '新消息', at: 5_000 }))
    assert.equal((sends[1] as { annotations?: readonly { tag: string }[] }).annotations?.[0]?.tag, 'lark_history')
  })

  it('refuses an empty allowlist until the open mode is acknowledged', async () => {
    const root = mkdtempSync(join(tmpdir(), 'lark-svc-'))
    roots.push(root)
    const { imp, sends } = fakeImp()
    const open = new LarkService({
      appId: 'cli_a',
      botName: 'DSH',
      templateId: 'lark-assistant',
      label: 'lark',
      imp,
      sessions: new SessionStore(root),
      outbound: { sendText: async () => ['om_out'] } as never,
      attachments: async () => ({ path: '/tmp/a' }),
      allowlist: () => [],
      allowlistAcknowledged: () => false,
    })
    const refused = await open.ingest(message())
    assert.equal(refused.ok, false)
    assert.equal(refused.error, 'not-acknowledged')
    assert.equal(sends.length, 0)

    const confirmed = new LarkService({
      appId: 'cli_a',
      botName: 'DSH',
      templateId: 'lark-assistant',
      label: 'lark',
      imp,
      sessions: new SessionStore(root),
      outbound: { sendText: async () => ['om_out'] } as never,
      attachments: async () => ({ path: '/tmp/a' }),
      allowlist: () => [],
      allowlistAcknowledged: () => true,
    })
    assert.equal((await confirmed.ingest(message())).ok, true)
    assert.equal(sends.length, 1)
  })

  it('binds a chat and forwards author id/name to imp', async () => {
    const root = mkdtempSync(join(tmpdir(), 'lark-svc-'))
    roots.push(root)
    const { imp, sends, deliverers } = fakeImp()
    const sentText: string[] = []
    const service = new LarkService({
      appId: 'cli_a',
      botName: 'DSH',
      templateId: 'lark-assistant',
      label: 'lark', allowlistAcknowledged: () => true,
      imp,
      sessions: new SessionStore(root),
      outbound: { sendText: async (_target: unknown, text: string) => { sentText.push(text); return ['om_out'] } } as never,
      attachments: async () => ({ path: '/tmp/a' }),
    })

    const result = await service.ingest(message())
    assert.equal(result.ok, true)
    const sent = sends[0] as { appId: string; trackId: string; author: { account: string; displayName?: string } }
    assert.equal(sent.appId, 'app-1')
    // The direct-chat channel label is fixed to "单聊": the title is `assistant name - 单聊`, without a chat_id suffix.
    assert.equal(sent.trackId, 'track-单聊')
    assert.equal(sent.author.account, 'ou_u')
    assert.equal(sent.author.displayName, 'snow')
  })

  it('uses the real group name as the channel label', async () => {
    const root = mkdtempSync(join(tmpdir(), 'lark-svc-'))
    roots.push(root)
    const { imp, sends } = fakeImp()
    const asked: string[] = []
    const service = new LarkService({
      appId: 'cli_a', botName: 'DSH', templateId: 'lark-assistant', label: 'lark', allowlistAcknowledged: () => true, imp,
      sessions: new SessionStore(root),
      outbound: { sendText: async () => ['om_out'] } as never,
      attachments: async () => ({ path: '/tmp/a' }),
      chatName: async chatId => { asked.push(chatId); return '产品群' },
    })
    const result = await service.ingest(message({ chatType: 'group' }))
    assert.equal(result.ok, true)
    assert.deepEqual(asked, ['oc_1'])
    assert.equal((sends[0] as { trackId: string }).trackId, 'track-产品群')
  })

  it('renames a group on its first message after load when the name changed', async () => {
    const root = mkdtempSync(join(tmpdir(), 'lark-svc-'))
    roots.push(root)
    const { imp, sends } = fakeImp()
    const relabels: Array<{ appId: string; trackId: string; label: string }> = []
    const retitles: string[] = []
    let chatName = '旧群名'
    const service = new LarkService({
      appId: 'cli_a', botName: 'DSH', templateId: 'lark-assistant', label: 'lark', allowlistAcknowledged: () => true,
      imp: {
        ...imp,
        tracks: {
          ...fakeTracks(),
          relabel: (appId, trackId, label) => { relabels.push({ appId, trackId, label }) },
          async retitle(_appId, trackId) { retitles.push(trackId); return { ok: true } },
        },
      },
      sessions: new SessionStore(root),
      outbound: { sendText: async () => ['om_out'] } as never,
      attachments: async () => ({ path: '/tmp/a' }),
      chatName: async () => chatName,
    })
    // The first message creates the binding, with the group name at that time as the label.
    await service.ingest(message({ chatType: 'group' }))
    assert.equal((sends[0] as { trackId: string }).trackId, 'track-旧群名')

    chatName = '新群名'
    const store = new SessionStore(root)
    const reloaded = new LarkService({
      appId: 'cli_a', botName: 'DSH', templateId: 'lark-assistant', label: 'lark', allowlistAcknowledged: () => true,
      imp: {
        ...imp,
        tracks: {
          ...fakeTracks(),
          relabel: (appId, trackId, label) => { relabels.push({ appId, trackId, label }) },
          async retitle(_appId, trackId) { retitles.push(trackId); return { ok: true } },
        },
      },
      sessions: store,
      outbound: { sendText: async () => ['om_out'] } as never,
      attachments: async () => ({ path: '/tmp/a' }),
      chatName: async () => chatName,
    })
    await reloaded.ingest(message({ chatType: 'group', messageId: 'om_2' }))

    assert.deepEqual(relabels, [{ appId: 'app-1', trackId: 'track-旧群名', label: '新群名' }])
    assert.deepEqual(retitles, ['track-旧群名'], 'issue title follows the new group name')
    assert.equal(store.get({ appId: 'cli_a', chatId: 'oc_1' })?.label, '新群名')
  })

  it('answers card actions through the imp interaction bridge', async () => {
    const root = mkdtempSync(join(tmpdir(), 'lark-svc-'))
    roots.push(root)
    const { imp } = fakeImp()
    const answers: Array<{ interactionId: string; approved?: boolean; answer?: string; selected?: readonly string[] }> = []
    const service = new LarkService({
      appId: 'cli_a', botName: 'DSH', templateId: 'lark-assistant', label: 'lark', allowlistAcknowledged: () => true,
      imp: {
        ...imp,
        interactions: {
          async answer(input) { answers.push(input); return 'answered' },
          async cancel() { return 'cancelled' },
        },
      },
      sessions: new SessionStore(root),
      outbound: { sendText: async () => [''] } as never,
      attachments: async () => ({ path: '/tmp/a' }),
    })

    const picked = await service.handleCardAction({
      action: { value: { action: 'imp_pick', interaction_id: 'int-1', choice: 'A' } },
    })
    assert.ok(JSON.stringify(picked).includes('选择：A'))
    assert.deepEqual(answers[0], { interactionId: 'int-1', answer: 'A' })

    const approved = await service.handleCardAction({
      action: { value: { action: 'imp_approve', interaction_id: 'int-2', decision: 'always' } },
    })
    assert.ok(JSON.stringify(approved).includes('决定：always'))
    assert.deepEqual(answers[1], { interactionId: 'int-2', approved: true })

    await service.handleCardAction({ action: { value: { action: 'imp_approve', interaction_id: 'int-3', decision: 'reject' } } })
    assert.deepEqual(answers[2], { interactionId: 'int-3', approved: false })

    const custom = await service.handleCardAction({
      action: { value: { action: 'imp_pick', interaction_id: 'int-4', source: 'custom' }, form_value: { custom: '选项C' } },
    })
    assert.ok(JSON.stringify(custom).includes('自定义：选项C'))
    assert.deepEqual(answers[3], { interactionId: 'int-4', answer: '选项C' })

    assert.equal(await service.handleCardAction({ action: { value: {} } }), undefined)
  })

  it('reports expired interactions instead of pretending success', async () => {
    const root = mkdtempSync(join(tmpdir(), 'lark-svc-'))
    roots.push(root)
    const { imp } = fakeImp()
    const service = new LarkService({
      appId: 'cli_a', botName: 'DSH', templateId: 'lark-assistant', label: 'lark', allowlistAcknowledged: () => true,
      imp: {
        ...imp,
        interactions: {
          async answer() { return 'not-found' },
          async cancel() { return 'not-found' },
        },
      },
      sessions: new SessionStore(root),
      outbound: { sendText: async () => [''] } as never,
      attachments: async () => ({ path: '/tmp/a' }),
    })
    const card = await service.handleCardAction({
      action: { value: { action: 'imp_pick', interaction_id: 'gone', choice: 'A' } },
    })
    assert.ok(JSON.stringify(card).includes('已过期'))
  })

  it('downloads attachments and passes their paths', async () => {    const root = mkdtempSync(join(tmpdir(), 'lark-svc-'))
    roots.push(root)
    const { imp, sends } = fakeImp()
    const service = new LarkService({
      appId: 'cli_a',
      botName: 'DSH',
      templateId: 'lark-assistant',
      label: 'lark', allowlistAcknowledged: () => true,
      imp,
      sessions: new SessionStore(root),
      outbound: { sendText: async () => [''] } as never,
      attachments: async input => ({ path: `/tmp/${input.key}` }),
    })
    await service.ingest(message({ messageType: 'image', text: '', attachments: [{ kind: 'image', key: 'img_1' }] }))
    const sent = sends[0] as { attachments: Array<{ kind: string; path: string }> }
    // imp distinguishes images and files by `kind`: it must be passed along here.
    assert.deepEqual(sent.attachments, [{ kind: 'image', path: '/tmp/img_1' }])
  })

  it('skips its own messages but accepts another bot in the same group', async () => {
    const root = mkdtempSync(join(tmpdir(), 'lark-svc-'))
    roots.push(root)
    const { imp, sends } = fakeImp()
    const service = new LarkService({
      appId: 'cli_a',
      botName: 'DSH',
      templateId: 'lark-assistant',
      label: 'lark', allowlistAcknowledged: () => true,
      imp,
      sessions: new SessionStore(root),
      outbound: { sendText: async () => [''] } as never,
      attachments: async input => ({ path: `/tmp/${input.key}` }),
      botInfo: async () => ({ openId: 'ou_self' }),
    })

    // Our own message: do not feed it back, avoiding turning our reply into another new comment.
    const self = await service.ingest(message({
      chatType: 'group',
      messageId: 'om_self',
      senderId: 'on_self',
      senderOpenId: 'ou_self',
      senderType: 'bot',
    }))
    assert.equal(self.ok, true)
    assert.equal(sends.length, 0, '自己的消息不产生评论')

    // Another bot in the same group: handled as an ordinary message — the two assistants rely on this to see each other.
    const other = await service.ingest(message({
      chatType: 'group',
      messageId: 'om_other',
      senderId: 'on_other',
      senderOpenId: 'ou_other',
      senderType: 'bot',
      text: '我这边收到了',
    }))
    assert.equal(other.ok, true)
    assert.equal(sends.length, 1, '其他机器人的消息照常进评论')
  })
})
