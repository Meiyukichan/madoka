/**
 * Regression test for skill catalog fetching: **cwd must be passed to the provider**.
 *
 * Background (noted in a comparison report, confirmed in source): the project-level skill
 * provider enumerates only by `cwd` (`SkillLookupOptions.cwd`,
 * `packages/skill/skill/src/index.ts:102-108`), and the official `tool-skill` also passes
 * `snapshot({ cwd: agent.session.header.cwd, signal, scope: agent })` (`:222`). If both snapshots
 * omit cwd, these skills **never appear** in the catalog.
 */
import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { collectSkills } from '../src/catalog.ts'
import { GuardState } from '../src/state.ts'

interface Recorded { scope?: object; cwd?: string }

function makeCtx(calls: Recorded[], skills: unknown) {
  return { get: (name: string) => (name === 'skills' ? skills : undefined) } as never
}

const fakeSkills = (calls: Recorded[]) => ({
  snapshot: async (options: Recorded = {}) => {
    calls.push({ ...options })
    return { skills: [{ name: `s${String(calls.length)}`, description: 'd' }], complete: true }
  },
})

const agentWith = (cwd: string) => ({ session: { header: { cwd } } }) as never

describe('collectSkills：cwd 透传', () => {
  it('有 live agent 时，两次 snapshot 都带 cwd（global 一次 + agent scope 一次）', async () => {
    const calls: Recorded[] = []
    const agent = agentWith('D:\\work\\proj')
    await collectSkills(makeCtx(calls, fakeSkills(calls)), new GuardState(), agent)

    assert.equal(calls.length, 2)
    assert.equal(calls[0].cwd, 'D:\\work\\proj', 'global 那次必须带 cwd')
    assert.equal(calls[0].scope, undefined)
    assert.equal(calls[1].cwd, 'D:\\work\\proj', 'agent 那次也必须带 cwd')
    assert.equal(calls[1].scope, agent)
  })

  it('没有 live agent 时，global 那次不带 cwd，也不会发第二次', async () => {
    const calls: Recorded[] = []
    await collectSkills(makeCtx(calls, fakeSkills(calls)), new GuardState(), undefined)

    assert.equal(calls.length, 1)
    assert.equal(calls[0].cwd, undefined)
  })

  it('cwd 为空串时不传（避免 provider 把空串当路径）', async () => {
    const calls: Recorded[] = []
    await collectSkills(makeCtx(calls, fakeSkills(calls)), new GuardState(), agentWith(''))

    assert.equal(calls.length, 2)
    assert.equal(calls[0].cwd, undefined)
    assert.equal(calls[1].cwd, undefined)
  })
})
