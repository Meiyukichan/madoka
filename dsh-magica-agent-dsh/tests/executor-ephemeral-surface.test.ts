/**
 * Surface contract used by castboard's ephemeral (portrait / router) sessions.
 *
 * If any of these members disappear from `AgentSessionHandle`, castboard silently
 * degrades (no quiescence wait, no compaction rotation) instead of failing loudly,
 * so they are asserted here at runtime.
 */
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, describe, it } from 'node:test'

import { createDshExecutor } from '../src/executor.ts'
import { AGENT_ID } from '../src/identity.ts'
import { getSessionStore, resetSessionStores } from '../src/sessions/store.ts'
import { resetApprovals } from '../src/sessions/approval.ts'
import { resetQuestions } from '../src/sessions/questions.ts'
import { resetMagicaSessionCache } from '../src/interactions/ownership.ts'
import { fakeAgents } from './helpers/fake-agent.ts'
import { fakeCtx } from './helpers/fake.ts'

const dirs: string[] = []
function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'agent-dsh-surface-'))
  dirs.push(dir)
  return dir
}

after(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true })
  resetSessionStores()
  resetApprovals()
  resetQuestions()
  resetMagicaSessionCache()
})

describe('ephemeral session surface', () => {
  it('exposes every member the board uses (parity with the host facade)', async () => {
    const dir = tempDir()
    const bundle = fakeAgents({ autoTurn: true, text: 'ok' })
    const ctx = fakeCtx({
      agents: bundle.registry,
      agentDefaultModel: { currentSelection: () => ({ provider: 'mock', model: 'mock-model' }) },
      dshHomePath: (...segments: string[]) => join(dir, ...segments),
    })
    const executor = createDshExecutor(ctx)
    let setupCtx: unknown
    const handle = await executor.start({
      prompt: 'hi',
      cwd: dir,
      title: 'surface',
      setup: agentCtx => { setupCtx = agentCtx },
    })

    assert.equal(typeof handle.id, 'string')
    assert.equal(typeof handle.resumed, 'boolean')
    assert.ok(handle.firstTurn instanceof Promise)

    for (const method of [
      'followup',
      'followupNamedContext',
      'injectContext',
      'steer',
      'pushNamedContext',
      'getState',
      'waitForQuiescence',
      'wake',
      'dispose',
    ] as const) {
      assert.equal(typeof handle[method], 'function', `handle.${method} must be exposed`)
    }

    await handle.firstTurn
    assert.notEqual(setupCtx, undefined, 'setup(agentCtx) must run')
    const state = handle.getState?.()
    assert.equal(typeof state, 'object')
    await handle.dispose()
  })

  it('records an ephemeral ledger entry in the shared store', async () => {
    const dir = tempDir()
    const bundle = fakeAgents({ autoTurn: true, text: 'ok' })
    const ctx = fakeCtx({
      agents: bundle.registry,
      agentDefaultModel: { currentSelection: () => ({ provider: 'mock', model: 'mock-model' }) },
      dshHomePath: (...segments: string[]) => join(dir, ...segments),
    })
    const executor = createDshExecutor(ctx)
    const handle = await executor.start({
      prompt: 'hi',
      cwd: dir,
      // Agent-specific knobs live in the bag; the executor must read them itself.
      agentOptions: {
        model: { provider: 'mock', model: 'mock-model' },
        permission: 'read-only',
      },
      metadata: { requestedAgent: 'claude', agentFallback: true },
    })
    await handle.firstTurn
    const store = getSessionStore(ctx)
    assert.ok(store !== null)
    const record = store?.get(handle.id)
    assert.equal(record?.kind, 'ephemeral')
    assert.equal(record?.agent, AGENT_ID, 'ledger stores the canonical agent id')
    assert.equal(record?.requestedAgent, 'claude', 'the alias the caller asked for is audited')
    assert.equal(record?.agentFallback, true)
    assert.equal(record?.permission, 'read-only', 'permission comes out of agentOptions')
    assert.equal(record?.model?.model, 'mock-model', 'model comes out of agentOptions')
    await handle.dispose()
  })

  it('reports its own model and workspace catalogs', async () => {
    const ctx = fakeCtx({
      llm: {
        listProviders: () => [{ id: 'mock', name: 'Mock' }],
        listModels: async (provider: string) => provider === 'mock'
          ? [{ id: 'mock-model', name: 'Mock Model' }]
          : [],
      },
      workspaceRegistry: {
        list: () => [{ id: 'w-1', path: 'C:/work/w', title: 'W' }],
      },
    })
    const executor = createDshExecutor(ctx)
    assert.deepEqual(await executor.listModels?.(), [{
      id: 'mock/mock-model',
      provider: 'mock',
      model: 'mock-model',
      label: 'Mock Model',
    }])
    assert.deepEqual(await executor.listWorkspaces?.(), [{
      id: 'w-1',
      path: 'C:/work/w',
      label: 'W',
    }])
  })
})
