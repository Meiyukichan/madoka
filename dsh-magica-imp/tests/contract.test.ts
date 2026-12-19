/**
 * Contract test for a pure-type package: this code only requires that **failing to compile is a failure**.
 *
 * The type package has no runtime behavior to test, so it tests whether "the contract is expressed completely":
 * a minimal fake implementation must pass the `ImpService` assignment check — that is the imp an access plugin sees.
 */
import test from 'node:test'
import assert from 'node:assert/strict'

import { IMP_SDK_VERSION, type ImpService, type ImpInteractionEvent } from '../src/index.ts'

/** A minimal but **complete** fake imp implementation: missing one method fails compilation here. */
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
  // 2: the tracks surface added optional per-channel reminder methods (setReminder / reminderOf).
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
