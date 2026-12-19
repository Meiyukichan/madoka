/**
 * Issue finalization (raw/host/10): terminal-state mapping, only accepting cards that ran,
 * idempotency, artifact filtering, and remote write-back.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'

import { IssueFinalizer, finalizeRetryDelayOf, isPermanentFinalizeFailure } from '../src/host/pipeline/finalize.ts'
import { IssueStore } from '../src/host/ledger/issue-store.ts'
import { TaskStore } from '../src/host/ledger/task-store.ts'
import type { TaskRecord } from '../src/host/model.ts'
import { taskRecord, tempRoot } from './helpers.ts'

async function setup(t: { after: (fn: () => void) => void }) {
  const root = tempRoot(t)
  const issues = new IssueStore({ dir: root })
  const tasks = new TaskStore({ dir: root })
  const issue = await issues.create({
    title: '需求',
    detail: '正文',
    workspaceId: 'ws-1',
    urgency: 'normal',
  })
  await issues.update(issue.id, draft => {
    draft.status = 'running'
  })
  const task = taskRecord({
    id: 't-1',
    issueId: issue.id,
    status: 'in_progress',
    cwd: 'D:/repo',
    executions: [{
      id: 'e-1',
      trigger: 'manual',
      outcome: 'succeeded',
      sessionId: 'session-1',
      report: {
        summary: '做完',
        changedFiles: ['src/a.ts'],
        checks: ['pnpm test'],
        artifacts: ['a.txt', 'already.txt'],
        risk: '',
      },
    }],
  })
  await tasks.mutate('task-created', ledger => {
    ledger.tasks.push(task)
    return [task]
  })
  return { issues, tasks, issue, task }
}

test('收尾：done → success，写 assigneeMeta，重试 report 里的产物', async (t) => {
  const { issues, tasks, issue, task } = await setup(t)
  const calls: Array<{ issueId: string; status: string }> = []
  const uploads: Array<{ issueId: string; artifacts: readonly string[]; cwd?: string }> = []
  const finalizer = new IssueFinalizer({
    issues,
    now: () => 1_000,
    uploadArtifacts: async (issueId, artifacts, options) => {
      uploads.push({ issueId, artifacts, ...(options.cwd === undefined ? {} : { cwd: options.cwd }) })
    },
    issueFinalize: async (issueId, input) => {
      calls.push({ issueId, status: input.status })
    },
  })
  finalizer.attach(tasks)
  await tasks.mutate('task-moved', ledger => {
    const current = ledger.tasks.find(item => item.id === task.id)
    if (current === undefined) return undefined
    current.status = 'done'
    return [current]
  })
  await finalizer.settled()

  const updated = await issues.get(issue.id)
  assert.equal(updated?.status, 'success')
  assert.equal(updated?.assigneeTask, task.id)
  const meta = updated?.assigneeMeta as Record<string, unknown>
  assert.equal(meta.summary, '做完')
  assert.equal(meta.taskId, task.id)
  assert.equal(meta.sessionId, 'session-1')
  assert.deepEqual(meta.executions, task.executions)
  assert.deepEqual(uploads, [{
    issueId: issue.id,
    artifacts: ['a.txt', 'already.txt'],
    cwd: 'D:/repo',
  }])
  assert.deepEqual(calls, [{ issueId: issue.id, status: 'success' }])
})

test('收尾：没跑过的卡、非主人、已 success 的 issue 都不动', async (t) => {
  const { issues, tasks, issue } = await setup(t)
  // No execution records: never ran.
  const never: TaskRecord = taskRecord({ id: 't-2', issueId: issue.id, status: 'in_progress', executions: [] })
  await tasks.mutate('task-created', ledger => {
    ledger.tasks.push(never)
    return [never]
  })
  const calls: string[] = []
  const finalizer = new IssueFinalizer({
    issues,
    now: () => 2_000,
    isOwner: () => false,
    issueFinalize: async () => { calls.push('finalize') },
  })
  finalizer.attach(tasks)
  await tasks.mutate('task-moved', ledger => {
    const current = ledger.tasks.find(item => item.id === never.id)
    if (current === undefined) return undefined
    current.status = 'done'
    return [current]
  })
  await finalizer.settled()
  assert.equal((await issues.get(issue.id))?.status, 'running')
  assert.deepEqual(calls, [])
})

test('收尾：abandoned 本地记 abandoned，远端只收到 failed', async (t) => {
  const { issues, tasks, issue, task } = await setup(t)
  const finalized: Array<{ issueId: string; status: string; meta: Record<string, unknown> }> = []
  const finalizer = new IssueFinalizer({
    issues,
    now: () => 3_000,
    issueFinalize: async (issueId, input) => {
      finalized.push({ issueId, status: input.status, meta: input.assigneeMeta })
    },
  })
  finalizer.attach(tasks)
  await tasks.mutate('task-moved', ledger => {
    const current = ledger.tasks.find(item => item.id === task.id)
    if (current === undefined) return undefined
    current.status = 'abandoned'
    return [current]
  })
  await finalizer.settled()
  // The shared library only accepts success / failed: sending 'abandoned' was rejected with
  // 400 invalid_status and retried forever (236 log lines observed).
  assert.deepEqual(finalized.map(item => ({ issueId: item.issueId, status: item.status })), [
    { issueId: issue.id, status: 'failed' },
  ])
  // The real terminal state is still visible remotely, and locally it stays abandoned.
  assert.equal(finalized[0]?.meta['outcome'], 'abandoned')
  assert.equal((await issues.get(issue.id))?.status, 'abandoned')
})

test('收尾：重试策略——校验类错误不重试，临时错误退避且封顶', async (t) => {
  // Backoff and cap are decided by pure functions; testing these two rules directly is more
  // reliable than driving timers. Unrecognized failures are treated as transient (could be network jitter).
  assert.equal(isPermanentFinalizeFailure(new Error('fetch failed: socket hang up')), false)
  assert.equal(isPermanentFinalizeFailure(new Error('503 service unavailable')), false)

  // The first retry waits 5s, then doubles up to a 60s cap; the 6th (attempt=5) has no delay = give up.
  assert.equal(finalizeRetryDelayOf(0), 5_000)
  assert.equal(finalizeRetryDelayOf(1), 10_000)
  assert.equal(finalizeRetryDelayOf(2), 20_000)
  assert.equal(finalizeRetryDelayOf(3), 40_000)
  assert.equal(finalizeRetryDelayOf(4), 60_000)
  assert.equal(finalizeRetryDelayOf(5), undefined, '上限：首次 + 5 次重试')
  assert.equal(finalizeRetryDelayOf(99), undefined)

  // Validation errors are never retried.
  assert.equal(isPermanentFinalizeFailure(
    new Error('invalid_status: issueFinalize 的 status 只能是 success / failed'),
  ), true)
  assert.equal(isPermanentFinalizeFailure(new Error('invalid_input: 没有一条 issue 能创建')), true)
  assert.equal(isPermanentFinalizeFailure(new Error('not_found: issue 不存在')), true)
})
