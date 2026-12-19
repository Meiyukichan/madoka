/**
 * Issue finalization: when a task reaches a terminal state, write the conclusion back to the issue it came from.
 *
 * ```text
 * task.done      ─┐
 * task.canceled  ─┼─→ issue.status = success / failed / abandoned
 * task.abandoned ─┘        └─→ assigneeMeta gets the final execution report + execution history
 *                              └─→ cloud-originated issues also call issueFinalize
 * ```
 *
 * ## Why subscribe to the ledger instead of patching every write path
 *
 * Tasks reach a terminal state through many entry points: settlement, dragging a card to done, cancellation, quick
 * rejection... patching each one is easy to miss. `TaskStore.subscribe()` delivers **committed** changes and covers every path.
 *
 * ## Idempotence
 *
 * Only issues still in flight (`routing` / `running`) are handled. Anything already `success` / `failed` /
 * `abandoned` is skipped, so repeatedly updating the same finished card never repeats remote requests.
 *
 * ## Only "actually ran" counts
 *
 * Finalization is an execution conclusion, so the card must have at least one execution record. When a person drags
 * a card that never ran into done/canceled, the issue stays untouched: that is a scheduling action, not an execution result.
 *
 * `archived` is not handled here: archiving is the user's way of filing cards, not an execution conclusion.
 *
 * @module dsh-magica-castboard/host/pipeline/finalize
 */
import { eventLog } from '../shared/event-log.ts'

import type { IssueRecord, IssueStatus } from '../model.ts'
import type { IssueStore } from '../ledger/issue-store.ts'
import type { TaskStore } from '../ledger/task-store.ts'
import type { ExecutionRecord, TaskRecord, TaskStatus } from '../model.ts'

export interface FinalizeRemoteInput {
  /** The shared library's `issueFinalize` accepts only these two values; the local extra `abandoned` is stored in `assigneeMeta.outcome`. */
  status: 'success' | 'failed'
  assigneeMeta: Record<string, unknown>
}

export interface IssueFinalizeDeps {
  readonly issues: IssueStore
  readonly now: () => number
  /**
   * Remote finalization (`issueFinalize`), called only for cloud-originated records; failures are logged only.
   */
  readonly issueFinalize?: (issueId: string, input: FinalizeRemoteInput) => Promise<void>
  /**
   * Retry the report's artifact list at terminal state. The list is authoritative;
   * this never guesses files. Omitted = no retry.
   */
  readonly uploadArtifacts?: (
    issueId: string,
    artifacts: readonly string[],
    options: { cwd?: string; description?: string },
  ) => Promise<void>
  /** Whether this process holds the storage lease (only the holder writes the issue ledger). */
  readonly isOwner?: () => boolean
}

/**
 * Task final state → (local issue final state, remote final state).
 *
 * The two are not always the same: locally we distinguish `success / failed / abandoned`, while
 * the shared library's `issueFinalize` accepts only `success / failed`. Previously `abandoned`
 * was sent as-is, rejected with 400 `invalid_status`, and retried every tick (observed: 236 log
 * lines and never converging). An abandoned card is recorded remotely as `failed`, with the
 * real outcome in `assigneeMeta.outcome`, matching runtime-worker's handling.
 */
const TERMINAL_TARGET: Readonly<Partial<Record<TaskStatus, {
  readonly local: IssueStatus
  readonly remote: FinalizeRemoteInput['status']
}>>> = {
  done: { local: 'success', remote: 'success' },
  canceled: { local: 'failed', remote: 'failed' },
  abandoned: { local: 'abandoned', remote: 'failed' },
}

/** Issue states that are still "in flight" -- only these may be finalized. */
const IN_FLIGHT: readonly IssueStatus[] = ['routing', 'running']

const STATUS_CHANGING_KINDS = new Set(['task-moved', 'task-updated', 'execution-recorded'])

/**
 * Remote error codes meaning "the request itself is invalid" (`call()` throws `${code}: ${reason}`).
 *
 * Retrying these yields the same result every time. Previously there was no classification and
 * an infinite fixed 5-second retry, so one `invalid_status` could flood the logs. Unrecognized
 * errors are still retried (could be network jitter).
 */
const PERMANENT_FAILURE = /^(invalid_|not_found|forbidden|unauthorized|permission_|conflict|stale|unsupported)/

/** Retry cadence; the count is the upper bound (see `scheduleRetry`). */
const RETRY_DELAYS_MS: readonly number[] = [5_000, 10_000, 20_000, 40_000, 60_000]

/**
 * Whether this error is worth retrying.
 *
 * 4xx validation errors (the remote clearly says the request is invalid) give the same result
 * however often retried and only flood logs; unrecognized errors are treated as transient
 * (could be network jitter).
 */
export function isPermanentFinalizeFailure(error: unknown): boolean {
  return PERMANENT_FAILURE.test(errorText(error))
}

/**
 * How long to wait before retry number `attempt`; returning `undefined` means the limit is
 * reached and the caller should give up.
 *
 * @param attempt - Number of retries already made (0 = first retry)
 */
export function finalizeRetryDelayOf(attempt: number): number | undefined {
  return attempt < RETRY_DELAYS_MS.length ? RETRY_DELAYS_MS[attempt] : undefined
}

function note(level: 'info' | 'warn', event: string, detail: string): void {
  eventLog(level, event, detail)
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/**
 * `assigneeMeta.executions` mirrors the task's `executions`; it is cloned so the async remote layer never receives a live ledger object.
 */
export function taskExecutions(task: TaskRecord): ExecutionRecord[] {
  return structuredClone(task.executions)
}

export class IssueFinalizer {
  private readonly deps: IssueFinalizeDeps
  private disposed = false
  /** Serial queue: when several tasks finalize in one tick, issue-ledger writes happen in commit order to avoid stepping on each other. */
  private chain: Promise<void> = Promise.resolve()
  /** Retry timers for a transient cloud write failure; a terminal task may never emit another event. */
  private readonly retries = new Map<string, ReturnType<typeof setTimeout>>()
  /** Retry count per issue (paired with `RETRY_DELAYS_MS` backoff and limit). */
  private readonly attempts = new Map<string, number>()

  constructor(deps: IssueFinalizeDeps) {
    this.deps = deps
  }

  attach(store: TaskStore): () => void {
    const unsubscribe = store.subscribe(change => {
      if (this.disposed) return
      if (!STATUS_CHANGING_KINDS.has(change.kind)) return
      const terminal = change.tasks.filter(task =>
        task.issueId !== undefined
        && task.issueId !== ''
        && TERMINAL_TARGET[task.status] !== undefined)
      if (terminal.length === 0) return
      // Subscribers receive live ledger records that may be changed again during async work, so snapshot first.
      const snapshot = terminal.map(task => structuredClone(task))
      this.chain = this.chain.then(async () => {
        for (const task of snapshot) {
          if (this.disposed) return
          await this.finalizeOne(task).catch((error: unknown) => {
            note('warn', 'issue-finalize-failed', `${task.issueId ?? '?'}: ${errorText(error)}`)
            this.scheduleRetry(task, error)
          })
        }
      })
    })
    return () => {
      this.disposed = true
      unsubscribe()
      for (const timer of this.retries.values()) clearTimeout(timer)
      this.retries.clear()
      this.attempts.clear()
    }
  }

  /**
   * Retry cadence after a remote failure: 5s → 10s → 20s → 40s → 60s (capped), at most 5 times.
   *
   * Previously fixed at 5 seconds, rescheduled on failure, **no limit and no error
   * classification**: once `invalid_status: issueFinalize status can only be success / failed`
   * was rejected with 400, it was retried every 5 seconds (observed: 283 log lines and never
   * converging). Validation errors give the same result however many retries, so classify
   * first, then back off.
   */
  private scheduleRetry(task: TaskRecord, error: unknown): void {
    if (this.disposed) return
    const key = task.issueId ?? ''
    if (key === '' || this.retries.has(key)) return
    const detail = error === undefined ? '' : errorText(error)
    // 4xx validation errors: the remote clearly says this request is invalid; retrying is pure noise.
    if (isPermanentFinalizeFailure(error)) {
      this.attempts.delete(key)
      note('warn', 'issue-finalize-rejected', `${key}: 不再重试（${detail}）`)
      return
    }
    const attempt = this.attempts.get(key) ?? 0
    const delay = finalizeRetryDelayOf(attempt)
    if (delay === undefined) {
      this.attempts.delete(key)
      note('warn', 'issue-finalize-gave-up', `${key}: 重试 ${String(attempt)} 次仍失败，放弃（${detail}）`)
      return
    }
    const timer = setTimeout(() => {
      this.retries.delete(key)
      if (this.disposed) return
      this.attempts.set(key, attempt + 1)
      void this.finalizeOne(task)
        .catch((next: unknown) => {
          note('warn', 'issue-finalize-retry-failed', `${key}: ${errorText(next)}`)
          this.scheduleRetry(task, next)
        })
    }, delay)
    timer.unref?.()
    this.retries.set(key, timer)
  }

  private async finalizeOne(task: TaskRecord): Promise<void> {
    const issueId = task.issueId
    if (issueId === undefined || issueId === '') return
    const entry = TERMINAL_TARGET[task.status]
    if (entry === undefined) return
    if (this.deps.isOwner !== undefined && !this.deps.isOwner()) return

    // No execution records = the card never ran; dragging it to a terminal state is a scheduling action, so do not overwrite the issue status with it.
    if (task.executions.length === 0) {
      note('info', 'issue-finalize-skipped', `${issueId}: 任务 ${task.id} 到 ${task.status} 但从没跑过执行，issue 状态不动`)
      return
    }

    // The issue ledger is lazy: without this a cold process would see `undefined` and skip finalization.
    await this.deps.issues.load()
    const issue = await this.deps.issues.get(issueId)
    if (issue === undefined) return
    // Idempotence: only finalize issues still in flight.
    if (!(IN_FLIGHT as readonly string[]).includes(issue.status)) {
      // No longer in-flight: nothing to do this round, and reset the retry count accumulated earlier.
      this.attempts.delete(issueId)
      return
    }
    if (issue.status === entry.local) {
      this.attempts.delete(issueId)
      return
    }

    // The conclusion belongs to the executor, so it goes into `assigneeMeta` (the output column), not `assignerMeta` (requirements from the dispatcher).
    // Only report fields and `executions` are overwritten: other `assigneeMeta` keys may have been written during
    // execution, and finalization should not wipe them.
    const report = [...task.executions].reverse().find(execution => execution.report !== undefined)?.report
    const sessionExecution = [...task.executions].reverse().find(execution => execution.sessionId !== undefined)
    const meta: Record<string, unknown> = {
      ...(issue.assigneeMeta ?? {}),
      ...(report !== undefined
        ? {
            summary: report.summary,
            changedFiles: report.changedFiles,
            checks: report.checks,
            artifacts: report.artifacts,
            risk: report.risk,
          }
        : {}),
      taskId: task.id,
      ...(sessionExecution?.sessionId !== undefined ? { sessionId: sessionExecution.sessionId } : {}),
      settledAt: this.deps.now(),
      executions: taskExecutions(task),
      // The remote records abandoned as failed; the real outcome goes here, do not lose it.
      ...(entry.remote === entry.local ? {} : { outcome: entry.local }),
    }
    // Cloud first: the local mirror is updated only after the shared library accepted the
    // terminal status. A missing face / failed write reaches the caller and is retried.
    if (this.deps.issueFinalize === undefined) {
      throw new Error('共享库不可用：不能更新 issue 终态')
    }
    await this.deps.issueFinalize(issueId, {
      status: entry.remote,
      assigneeMeta: meta,
    })

    const artifacts = report?.artifacts ?? []
    if (artifacts.length > 0 && this.deps.uploadArtifacts !== undefined) {
      // Retry exactly the report's list; upload failure must not block the issue status.
      await this.deps.uploadArtifacts(issueId, artifacts, {
        ...(task.cwd === undefined ? {} : { cwd: task.cwd }),
        ...(report?.summary === undefined ? {} : { description: report.summary }),
      }).catch((error: unknown) => {
        note('warn', 'issue-finalize-artifacts-failed', `${issueId}: ${errorText(error)}`)
      })
    }

    const updated: IssueRecord | undefined = await this.deps.issues.update(issueId, draft => {
      draft.status = entry.local
      draft.assigneeMeta = meta
      // Pin the lineage again: the task is certainly still in the ledger at finalization.
      draft.assigneeTask = task.id
    }, 'issue-updated')
    if (updated === undefined) throw new Error(`issue ${issueId} 的本地镜像更新失败`)
    // This round fully succeeded: clear the retry count so it does not affect the next one.
    this.attempts.delete(issueId)
    note('info', 'issue-finalized', `${issueId} → ${entry.local}（远端 ${entry.remote}；任务 ${task.id} ${task.status}）`)
  }

  /** Wait for queued finalizations to finish (for tests; production does not need to await this). */
  async settled(): Promise<void> {
    await this.chain
  }
}
