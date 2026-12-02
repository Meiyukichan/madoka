import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import {
  ensureAgentExecutors,
  type AgentExecutor,
} from '@meiyukichan/dsh-magica-spellbook/agent'

import { createAgentInteractionFace } from '../src/host/exec/agent-interactions.ts'
import { createAgentSessions } from '../src/host/exec/agent-sessions.ts'

function fakeCtx(): unknown {
  const services = new Map<string, unknown>()
  const root = {
    get: (name: string) => services.get(name),
    provide: (name: string, value: unknown) => { services.set(name, value) },
  }
  return { root }
}

function fakeExecutor(seen: string[], starts: Array<Record<string, unknown>> = []): AgentExecutor {
  return {
    descriptor: {
      id: '@meiyukichan/dsh-magica-agent-dsh',
      aliases: ['dsh'],
      label: 'fake',
      capabilities: {
        sessions: true,
        resume: true,
        detached: true,
        interactions: true,
        approvals: true,
        questions: true,
        store: false,
        workspace: false,
        http: false,
        runtime: false,
        permissions: ['workspace-write'],
        models: false,
      },
    },
    start: async (input: Record<string, unknown>) => {
      seen.push('start')
      starts.push(input)
      return {
        id: 'fake-session',
        resumed: false,
        firstTurn: Promise.resolve({ completed: true, texts: ['ok'] }),
        followup: async () => ({ completed: true, texts: [] }),
        followupNamedContext: async () => ({ completed: true, texts: [] }),
        cancel: () => undefined,
        dispose: async () => undefined,
      }
    },
    listPendingInteractions: async () => [{
      id: 'i-1',
      sessionId: 'fake-session',
      kind: 'approval',
      title: 'run',
      body: 'allow?',
      createdAt: 1,
    }],
    approvals: {
      list: async () => [],
      answer: async () => { seen.push('approval') },
    },
    sessionsApi: {} as never,
    interactionsApi: {} as never,
    questions: { list: async () => [], answer: async () => undefined, cancel: async () => undefined },
    store: {},
    workspaces: {},
    http: {},
    runtime: { constants: {} },
  }
}

describe('castboard agent executor adapters', () => {
  it('start resolves dsh and marks the handle actual agent', async () => {
    const ctx = fakeCtx()
    const seen: string[] = []
    const starts: Array<Record<string, unknown>> = []
    const executor = fakeExecutor(seen, starts)
    ensureAgentExecutors(ctx).register({
      descriptor: executor.descriptor,
      source: 'test',
      executor,
    })
    const sessions = createAgentSessions({ ctx })
    assert.ok(sessions !== undefined)
    const handle = await sessions.start({
      task: { id: 't', title: 'T', workspaceId: 'w', cwd: 'C:/tmp/w', agent: 'dsh' },
    } as never)
    assert.equal(handle.agent, '@meiyukichan/dsh-magica-agent-dsh')
    assert.equal(handle.agentFallback, undefined, 'an alias that resolves is not a fallback')
    assert.equal(starts[0]?.humanInteraction, true, 'board-created workspace sessions must leave approvals to the board')
    assert.deepEqual(seen, ['start'])
  })

  it('marks a missing agent as a fallback instead of comparing alias to id', async () => {
    const ctx = fakeCtx()
    const seen: string[] = []
    const executor = fakeExecutor(seen)
    ensureAgentExecutors(ctx).register({ descriptor: executor.descriptor, source: 'test', executor })
    const sessions = createAgentSessions({ ctx })
    assert.ok(sessions !== undefined)
    const handle = await sessions.start({
      task: { id: 't', title: 'T', workspaceId: 'w', cwd: 'C:/tmp/w', agent: 'claude' },
    } as never)
    assert.equal(handle.agent, '@meiyukichan/dsh-magica-agent-dsh')
    assert.equal(handle.agentFallback, true)
  })

  it('passes model/permission/preset inside agentOptions and records the requested alias', async () => {
    const ctx = fakeCtx()
    const seen: string[] = []
    const starts: Array<Record<string, unknown>> = []
    const executor = fakeExecutor(seen, starts)
    ensureAgentExecutors(ctx).register({ descriptor: executor.descriptor, source: 'test', executor })
    const sessions = createAgentSessions({ ctx })
    assert.ok(sessions !== undefined)
    await sessions.start({
      task: {
        id: 't',
        title: 'T',
        workspaceId: 'w',
        cwd: 'C:/tmp/w',
        agent: 'dsh',
        presetId: 'p-1',
      },
      permission: 'read-only',
      model: { provider: 'mock', model: 'm' },
    } as never)
    const start = starts[0]!
    assert.deepEqual(start.agentOptions, {
      model: { provider: 'mock', model: 'm' },
      permission: 'read-only',
      presetId: 'p-1',
    }, `got ${JSON.stringify(start.agentOptions)}`)
    assert.equal(start.model, undefined)
    assert.equal(start.permission, undefined)
    assert.deepEqual(start.metadata, {
      taskId: 't',
      projectId: 'w',
      requestedAgent: 'dsh',
      agentFallback: false,
    }, `got ${JSON.stringify(start.metadata)}`)
  })

  it('interaction face lists and answers via the registered executor', async () => {
    const ctx = fakeCtx()
    const seen: string[] = []
    ensureAgentExecutors(ctx).register({
      descriptor: fakeExecutor(seen).descriptor,
      source: 'test',
      executor: fakeExecutor(seen),
    })
    const face = createAgentInteractionFace(ctx)
    assert.equal((await face.listPendingApprovals?.() ?? []).length, 1)
    await face.answerApproval?.({ id: 'i-1', sessionId: 'fake-session', approved: true })
    assert.deepEqual(seen, ['approval'])
  })
})
