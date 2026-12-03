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

function fakeImp() {
  const sends: unknown[] = []
  const deliverers = new Map<string, (message: { text: string; attachments?: readonly string[] }, route?: { label: string; appId: string; trackId: string }) => Promise<void> | void>()
  const imp: ImpFace = {
    apps: {
      async create() {
        return { ok: true, app: { appId: 'app-1' } }
      },
    },
    tracks: {
      createTrack(_appId, input) {
        return { trackId: `track-${input.label}` }
      },
    },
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
  it('binds a chat and forwards author id/name to imp', async () => {
    const root = mkdtempSync(join(tmpdir(), 'lark-svc-'))
    roots.push(root)
    const { imp, sends, deliverers } = fakeImp()
    const sentText: string[] = []
    const service = new LarkService({
      appId: 'cli_a',
      botName: 'DSH',
      templateId: 'lark-assistant',
      label: 'lark',
      imp,
      sessions: new SessionStore(root),
      outbound: { sendText: async (_target: unknown, text: string) => { sentText.push(text); return ['om_out'] } } as never,
      attachments: async () => ({ path: '/tmp/a' }),
    })

    const result = await service.ingest(message())
    assert.equal(result.ok, true)
    const sent = sends[0] as { appId: string; trackId: string; author: { account: string; displayName?: string } }
    assert.equal(sent.appId, 'app-1')
    assert.equal(sent.trackId, `track-${'lark'}`)
    assert.equal(sent.author.account, 'ou_u')
    assert.equal(sent.author.displayName, 'snow')

    await deliverers.get('lark')?.({ text: '回复内容' }, { label: 'lark', appId: 'app-1', trackId: 'track-lark' })
    assert.deepEqual(sentText, ['回复内容'])
  })

  it('turns card actions into a result card', () => {
    const root = mkdtempSync(join(tmpdir(), 'lark-svc-'))
    roots.push(root)
    const { imp } = fakeImp()
    const service = new LarkService({
      appId: 'cli_a', botName: 'DSH', templateId: 'lark-assistant', label: 'lark', imp,
      sessions: new SessionStore(root),
      outbound: { sendText: async () => [''] } as never,
      attachments: async () => ({ path: '/tmp/a' }),
    })
    const card = service.handleCardAction({ action: { value: { action: 'imp_pick', choice: 'A' } } })
    assert.ok(card !== undefined)
    const text = JSON.stringify(card)
    assert.ok(text.includes('选择：A'))
    assert.equal(service.handleCardAction({ action: { value: {} } }), undefined)
  })

  it('downloads attachments and passes their paths', async () => {    const root = mkdtempSync(join(tmpdir(), 'lark-svc-'))
    roots.push(root)
    const { imp, sends } = fakeImp()
    const service = new LarkService({
      appId: 'cli_a',
      botName: 'DSH',
      templateId: 'lark-assistant',
      label: 'lark',
      imp,
      sessions: new SessionStore(root),
      outbound: { sendText: async () => [''] } as never,
      attachments: async input => ({ path: `/tmp/${input.key}` }),
    })
    await service.ingest(message({ messageType: 'image', text: '', attachments: [{ kind: 'image', key: 'img_1' }] }))
    const sent = sends[0] as { attachments: Array<{ path: string }> }
    assert.deepEqual(sent.attachments, [{ path: '/tmp/img_1' }])
  })
})
