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

/** 逼出一次 fail-fast 提问：直接调第一个 waterfall 监听器（sessionId 必须与安装时一致）。 */
function askOnce(ctx: ReturnType<typeof fakeCtx>, sessionId: string): Promise<unknown> {
  return ctx.invoke(
    'user-questions/request',
    { agent: { session: { id: sessionId } }, questions: [{ id: 'q1', question: 'x' }] },
    async () => ({ answers: [] }),
  ) as Promise<unknown>
}

describe('交互日志落盘', () => {
  /**
   * 提到 describe 级，因为日志根目录是**进程级事实**：`questions.ts` 的 `logRoot` 在第一次
   * 装监听时解析并记住，之后重建只沿用它（避免日志分裂成两处、原文件不再增长）。所以在同一个
   * 进程里，第二个测试拿不到自己的 home —— 它只能沿用这个。
   */
  const home = mkdtempSync(join(tmpdir(), 'spellbook-log-home-'))
  const SESSION = 'log-probe'
  const SESSION2 = 'log-probe-2'

  it('日志根目录取自宿主的 dshHomePath，且目录名是单段（不再有 questions 子目录）', async () => {
    const ctx = fakeCtx({ dshHomePath: (...segments: string[]) => join(home, ...segments) })
    disposeInteractionLogger()

    installFailFastQuestionAnswerer(ctx, SESSION)
    // fail-fast 的语义就是「拒绝并告诉模型这里不接受人类输入」
    await assert.rejects(askOnce(ctx, SESSION), /does not accept human input/)
    disposeInteractionLogger()

    const logsRoot = join(home, 'logs')
    const dirs = readdirSync(logsRoot)
    assert.deepEqual(dirs, ['dsh-magica-spellbook'], '只有一个单段目录，没有 questions/ 子目录')

    const files = readdirSync(join(logsRoot, 'dsh-magica-spellbook'))
    assert.ok(files.length >= 1)
    const text = readFileSync(join(logsRoot, 'dsh-magica-spellbook', files[0] as string), 'utf8')
    assert.match(text, /question\.fail-fast/)
    // 事件靠 event 字段区分，而不是靠子目录
    assert.match(text, /"event":"question\.fail-fast"/)
  })

  it('重建时沿用第一次解析出的根目录，不会落回 $DSH_HOME', async () => {
    // 上面那个测试已经把 `logRoot` 钉在这个 home 下。这里故意不给 `dshHomePath`：
    // 共享日志实例被回收后重建时本来就拿不到 ctx，按设计应当沿用上次的根目录。
    // 退回默认策略会让日志落到另一处，而原文件从此不再增长——那正是要避免的。
    const ctx = fakeCtx()
    disposeInteractionLogger()
    installFailFastQuestionAnswerer(ctx, SESSION2)
    assert.equal(ctx.listenerCount('user-questions/request'), 1, 'fail-fast 应注册到 user-questions/request')
    await assert.rejects(askOnce(ctx, SESSION2), /does not accept human input/)
    disposeInteractionLogger()

    const dirs = readdirSync(join(home, 'logs'))
    assert.deepEqual(dirs, ['dsh-magica-spellbook'], '沿用同一个根目录，没有分裂出第二个')
    // setup.mjs 把 DSH_HOME 指到了临时目录；这条顺便确认测试环境没有碰真实用户目录。
    assert.notEqual(resolveDshHome(), join(homedir(), '.dsh'))
  })
})
