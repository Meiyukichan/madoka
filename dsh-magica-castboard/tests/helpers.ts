/**
 * Test fixtures: temp dirs and the minimal valid records for tasks / issues / comments.
 *
 * Record shapes follow the host's internal contract (`src/host/model.ts`): the issue primary
 * key is `id`, checklist items use `checked`, and comments carry `origin` / `role` /
 * `authorType` / `threadId`.
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import type { ChecklistItem, IssueRecord, TaskRecord, ThreadComment } from '../src/host/model.ts'

/** Create a temp storage dir and register cleanup when the test ends. */
export function tempRoot(t: { after: (fn: () => void) => void }): string {
  const root = mkdtempSync(join(tmpdir(), 'castboard-b18-'))
  t.after(() => { rmSync(root, { recursive: true, force: true }) })
  return root
}

/** An unchecked checklist item. */
export function checklistItem(text: string, overrides: Partial<ChecklistItem> = {}): ChecklistItem {
  return { id: `k-${text.replace(/\s+/g, '-')}`, text, checked: false, ...overrides }
}

/** Minimal valid task record. */
export function taskRecord(overrides: Partial<TaskRecord> = {}): TaskRecord {
  return {
    id: 't-1',
    title: '补检测',
    detail: '把检测补上',
    workspaceId: 'ws-1',
    cwd: 'D:/repo',
    urgency: 'normal',
    status: 'todo',
    blocked: false,
    execution: { mode: 'queue' },
    createdAt: 1_000,
    updatedAt: 1_000,
    createdBy: { kind: 'user' },
    updatedBy: { kind: 'user' },
    executions: [],
    ...overrides,
  }
}

/** Minimal valid issue record (id must be UUID-shaped). */
export function issueRecord(overrides: Partial<IssueRecord> = {}): IssueRecord {
  return {
    id: '11111111-1111-4111-8111-111111111111',
    title: '待规划',
    detail: '正文',
    urgency: 'normal',
    status: 'pending',
    workspaceId: 'ws-1',
    createdAt: 1_000,
    updatedAt: 1_000,
    ...overrides,
  }
}

/** A minimal valid comment. */
export function threadComment(overrides: Partial<ThreadComment> = {}): ThreadComment {
  return {
    id: 'c-1',
    body: '收到',
    createdAt: 1_000,
    role: 'assigner',
    authorType: 'agent',
    origin: 'local',
    ...overrides,
  }
}
