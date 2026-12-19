import assert from 'node:assert/strict'
import { mkdtempSync, readdirSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, it } from 'node:test'
import {
  disposeInteractionLogger,
  installFailFastQuestionAnswerer,
  resetQuestions,
  setInteractionLogger,
} from '../../src/sessions/questions.ts'
import { fakeCtx } from '../helpers/fake.ts'
import { resolveDshHome } from '../../src/core/home.ts'
import { homedir } from 'node:os'

afterEach(() => {
  setInteractionLogger(null)
  disposeInteractionLogger()
  resetQuestions()
})

/** Force a fail-fast question: call the first waterfall listener directly (sessionId must match the installed one). */
function askOnce(ctx: ReturnType<typeof fakeCtx>, sessionId: string): Promise<unknown> {
  return ctx.invoke(
    'user-questions/request',
    { agent: { session: { id: sessionId } }, questions: [{ id: 'q1', question: 'x' }] },
    async () => ({ answers: [] }),
  ) as Promise<unknown>
}

describe('交互日志落盘', () => {
  /**
   * Hoisted to describe level because the log root is a **process-level fact**: `questions.ts`'s `logRoot`
   * is resolved and remembered on the first listener install, and rebuilds reuse it (avoiding logs splitting
   * across two places and the original file stopping its growth). So in the same process, the second test
   * cannot get its own home—it can only reuse this one.
   */
  const home = mkdtempSync(join(tmpdir(), 'spellbook-log-home-'))
  const SESSION = 'log-probe'
  const SESSION2 = 'log-probe-2'

  it('日志根目录取自宿主的 dshHomePath，且目录名是单段（不再有 questions 子目录）', async () => {
    const ctx = fakeCtx({ dshHomePath: (...segments: string[]) => join(home, ...segments) })
    disposeInteractionLogger()

    installFailFastQuestionAnswerer(ctx, SESSION)
    // fail-fast semantics: "reject and tell the model this place does not accept human input"
    await assert.rejects(askOnce(ctx, SESSION), /does not accept human input/)
    disposeInteractionLogger()

    const logsRoot = join(home, 'logs')
    const dirs = readdirSync(logsRoot)
    assert.deepEqual(dirs, ['dsh-magica-spellbook'], '只有一个单段目录，没有 questions/ 子目录')

    const files = readdirSync(join(logsRoot, 'dsh-magica-spellbook'))
    assert.ok(files.length >= 1)
    const text = readFileSync(join(logsRoot, 'dsh-magica-spellbook', files[0] as string), 'utf8')
    assert.match(text, /question\.fail-fast/)
    // Events are distinguished by the event field, not by subdirectories
    assert.match(text, /"event":"question\.fail-fast"/)
  })

  it('重建时沿用第一次解析出的根目录，不会落回 $DSH_HOME', async () => {
    // The previous test already pinned `logRoot` under this home. Here `dshHomePath` is deliberately omitted:
    // when the shared log instance is reclaimed and rebuilt it has no ctx anyway, and by design should reuse the previous root.
    // Falling back to the default policy would land logs elsewhere and the original file would stop growing—exactly what we avoid.
    const ctx = fakeCtx()
    disposeInteractionLogger()
    installFailFastQuestionAnswerer(ctx, SESSION2)
    assert.equal(ctx.listenerCount('user-questions/request'), 1, 'fail-fast 应注册到 user-questions/request')
    await assert.rejects(askOnce(ctx, SESSION2), /does not accept human input/)
    disposeInteractionLogger()

    const dirs = readdirSync(join(home, 'logs'))
    assert.deepEqual(dirs, ['dsh-magica-spellbook'], '沿用同一个根目录，没有分裂出第二个')
    // setup.mjs points DSH_HOME at a temp directory; this also confirms the test environment does not touch the real user directory.
    assert.notEqual(resolveDshHome(), join(homedir(), '.dsh'))
  })
})
