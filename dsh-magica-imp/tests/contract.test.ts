/**
 * 纯类型包的契约测试：这段代码只要求**编译不过就是错**。
 *
 * 类型包没有运行时行为可测，所以测的是「契约是否表达完整」：
 * 一个最小的假实现必须能通过 `ImpService` 的赋值检查——它就是接入插件眼里的 imp。
 */
import test from 'node:test'
import assert from 'node:assert/strict'

import { IMP_SDK_VERSION, type ImpService, type ImpInteractionEvent } from '../src/index.ts'

/** 一个最小但**完整**的 imp 假实现：少一个方法这里就编译不过。 */
const fakeImp: ImpService = {
  apps: {
    async create() {
      return { ok: true, app: { appId: 'app-1' } }
    },
    list: () => [],
    get: () => undefined,
    byName: () => undefined,
    onChange: () => () => undefined,
    async setBot() {},
    async setOwner() {},
    readProfile() {
      return { name: '助手', persona: '', skills: [] }
    },
    async updateProfile() {
      return { ok: true }
    },
  },
  tracks: {
    createTrack() {
      return { trackId: 'track-1' }
    },
    getTrack() {
      return undefined
    },
    relabel() {},
    async retitle() {
      return { ok: true }
    },
    tracksOf: () => [],
    trackOfIssue: () => undefined,
    allIssueIds: () => [],
    hasSeen: () => false,
    markSeen: () => false,
    touchTurn() {},
    removeApp() {},
  },
  messages: {
    async send() {
      return { ok: true }
    },
    onResponse() {
      return () => undefined
    },
  },
  interactions: {
    async answer() {
      return 'answered'
    },
    async cancel() {
      return 'cancelled'
    },
  },
}

test('ImpService 的最小实现可用，握手版本是正整数', () => {
  assert.equal(fakeImp.tracks.createTrack('app-1', { label: '单聊' }).trackId, 'track-1')
  // 2：tracks 面新增了按频道配置提醒的可选方法（setReminder / reminderOf）。
  assert.equal(IMP_SDK_VERSION, 2)
})

test('交互事件形状覆盖接入方推卡片需要的字段', () => {
  const event: ImpInteractionEvent = {
    event: 'requested',
    sessionId: 'session-1',
    interaction: {
      id: 'i-1',
      kind: 'question',
      title: '今晚吃啥',
      body: '',
      options: [{ label: '在家做' }],
      createdAt: 1,
    },
  }
  assert.equal(event.interaction.kind, 'question')
})
