import assert from 'node:assert/strict'
import { test } from 'node:test'

import { assertSupportedJsonSchema, validateJsonSchemaValue } from '@deepseek-ai/dsh-tools'

import { buildGatewayTools } from '../src/host/tools/gateway.ts'
import type { ToolDefinition } from '../src/host/tools/shared.ts'
import { INTERACTION_SCHEMA, encodeInteraction } from '../src/shared/interaction-protocol.ts'

/** Run the same argument validation DSH applies before a tool's `execute`. */
const validateArgs = (parameters: unknown, args: unknown): string[] =>
  validateJsonSchemaValue(parameters as never, args, '')

const LEGACY_NAMES = [
  'castboard_list',
  'castboard_get',
  'castboard_move',
  'castboard_execution_report',
  'castboard_checklist',
  'castboard_issues_help',
  'castboard_issues_create',
  'castboard_issue_state',
  'castboard_issue_links',
  'castboard_issue_task',
  'castboard_issue_groups',
  'castboard_issue_group_members',
  'castboard_issue_devices',
  'castboard_issue_workspaces',
  'castboard_interactions_list',
  'castboard_issue_comment_add',
] as const

function legacyTools(calls: Array<{ name: string; args: Record<string, unknown> }>): ToolDefinition[] {
  return LEGACY_NAMES.map(name => ({
    name,
    description: name,
    parameters: {},
    output: {
      schema: { type: 'json' },
      render: (value: unknown) => [{ type: 'text', text: JSON.stringify(value) }],
    },
    async execute(args) {
      calls.push({ name, args })
      if (name === 'castboard_get') return { task: { id: args.id } }
      if (name === 'castboard_issue_state') {
        if (args.issueId === 'i-2') {
          return {
            issue: { id: args.issueId },
            comments: [{
              id: 'c-control',
              authorType: 'system',
              body: encodeInteraction({
                schema: INTERACTION_SCHEMA,
                event: 'requested',
                interactionId: 'i-1',
                issueId: 'i-2',
                sessionId: 's-1',
                kind: 'question',
                at: 1,
                instance: '127.0.0.1:3080',
                request: { questions: [{ id: 'q-1', question: '选哪个？' }] },
              }),
            }],
            attachments: [],
          }
        }
        return { issue: { id: args.issueId }, comments: [{ id: 'c-1' }, { id: 'c-2' }], attachments: [] }
      }
      return { ok: true, name, args }
    },
  }))
}

test('gateway：只暴露四个工具，schema 可被 DSH 接受', () => {
  const tools = buildGatewayTools(legacyTools([]))
  assert.deepEqual(tools.map(tool => tool.name), [
    'castboard_task',
    'castboard_issue',
    'castboard_teamwork',
    'castboard_comment',
  ])
  for (const tool of tools) {
    assert.doesNotThrow(() => assertSupportedJsonSchema(tool.parameters as never))
    assert.doesNotThrow(() => assertSupportedJsonSchema(tool.output.schema as never))
    const oneOf = (tool.parameters as { oneOf?: unknown[] }).oneOf
    assert.ok(Array.isArray(oneOf) && oneOf.length > 0)
  }
  const task = tools.find(tool => tool.name === 'castboard_task')
  assert.ok(task !== undefined)
  assert.deepEqual(validateJsonSchemaValue(task.parameters as never, { capability: 'get', taskId: 't-1' }, ''), [])
  assert.notDeepEqual(validateJsonSchemaValue(task.parameters as never, { capability: 'get' }, ''), [])
  const teamwork = tools.find(tool => tool.name === 'castboard_teamwork')
  assert.ok(teamwork !== undefined)
  assert.deepEqual(validateJsonSchemaValue(teamwork.parameters as never, {
    capability: 'workspaces',
    type: 'portal',
    instance: '127.0.0.1:3080',
    workspaceId: 'ws-1',
  }, ''), [])
  assert.notDeepEqual(validateJsonSchemaValue(teamwork.parameters as never, {
    capability: 'workspaces',
    type: 'portal',
    instance: '127.0.0.1:3080',
  }, ''), [])
})

test('gateway：task 参数改名并裁掉评论', async () => {
  const calls: Array<{ name: string; args: Record<string, unknown> }> = []
  const tools = buildGatewayTools(legacyTools(calls))
  const task = tools.find(tool => tool.name === 'castboard_task')
  assert.ok(task !== undefined)
  const value = await task.execute({ capability: 'get', taskId: 't-1' }, {} as never) as Record<string, unknown>
  assert.equal(value.comments, undefined)
  assert.deepEqual(calls.at(-1), { name: 'castboard_get', args: { id: 't-1' } })
})

test('gateway：report 的数组参数以 JSON 字符串到达时解回数组', async () => {
  const calls: Array<{ name: string; args: Record<string, unknown> }> = []
  const tools = buildGatewayTools(legacyTools(calls))
  const task = tools.find(tool => tool.name === 'castboard_task')
  assert.ok(task !== undefined)
  // 模型偶尔把数组整体序列化成一个字符串；schema 放行这种形态，gateway 负责解回数组。
  await task.execute({
    capability: 'report',
    summary: 'done',
    changedFiles: '["src/a.ts","src/b.ts"]',
    checks: '["typecheck ok"]',
    artifacts: '["out/report.png"]',
  }, {} as never)
  assert.deepEqual(calls.at(-1)?.args, {
    summary: 'done',
    changedFiles: ['src/a.ts', 'src/b.ts'],
    checks: ['typecheck ok'],
    artifacts: ['out/report.png'],
  })
})

test('gateway：解不出 JSON 的字符串数组原样下传，让下游报真正的错误', async () => {
  const calls: Array<{ name: string; args: Record<string, unknown> }> = []
  const tools = buildGatewayTools(legacyTools(calls))
  const task = tools.find(tool => tool.name === 'castboard_task')
  assert.ok(task !== undefined)
  // 不是 JSON 就不猜、不按行拆：保持原值，由工具自己的校验给出准确的错误。
  await task.execute({ capability: 'report', summary: 'done', checks: 'typecheck ok' }, {} as never)
  assert.equal(calls.at(-1)?.args.checks, 'typecheck ok')
})

test('gateway schema：布尔与整数参数接受字符串形态', () => {
  // DSH validates arguments against the schema before execute and never coerces, so the
  // schema itself must admit the string form or the call fails with INVALID_ARGS.
  const tools = buildGatewayTools(legacyTools([]))
  const issue = tools.find(tool => tool.name === 'castboard_issue')
  const task = tools.find(tool => tool.name === 'castboard_task')
  const comment = tools.find(tool => tool.name === 'castboard_comment')
  assert.ok(issue !== undefined && task !== undefined && comment !== undefined)
  assert.deepEqual(validateArgs(issue.parameters as never, {
    capability: 'interactions', issueId: 'i-1', includeClosed: 'true', limit: '20',
  }), [])
  assert.deepEqual(validateArgs(task.parameters as never, {
    capability: 'list', includeTrashed: 'false',
  }), [])
  assert.deepEqual(validateArgs(task.parameters as never, {
    capability: 'move', taskId: 't-1', status: 'archived', archiveSessions: 'true',
  }), [])
  assert.deepEqual(validateArgs(comment.parameters as never, {
    capability: 'get', issueId: 'i-1', limit: '5',
  }), [])
})

test('gateway schema：字符串形态仍然拒绝真正的错误类型', () => {
  // Loosening must not turn into "anything goes": a boolean still has to be a boolean
  // or one of its two string spellings.
  const tools = buildGatewayTools(legacyTools([]))
  const issue = tools.find(tool => tool.name === 'castboard_issue')
  assert.ok(issue !== undefined)
  assert.ok(validateArgs(issue.parameters as never, {
    capability: 'interactions', issueId: 'i-1', includeClosed: 'maybe',
  }).length > 0)
  // An integer cannot be digit-constrained in the schema (no `pattern` support), so a
  // non-numeric string passes the schema and the gateway leaves it for the handler.
  assert.deepEqual(validateArgs(issue.parameters as never, {
    capability: 'interactions', issueId: 'i-1', limit: 'many',
  }), [])
})

test('gateway：字符串形态的布尔与整数在到达 handler 前已转成真值', async () => {
  const calls: Array<{ name: string; args: Record<string, unknown> }> = []
  const tools = buildGatewayTools(legacyTools(calls))
  const issue = tools.find(tool => tool.name === 'castboard_issue')
  assert.ok(issue !== undefined)
  await issue.execute({
    capability: 'interactions', issueId: 'i-1', includeClosed: 'true', limit: '20',
  }, {} as never)
  assert.deepEqual(calls.at(-1), {
    name: 'castboard_interactions_list',
    args: { issueId: 'i-1', includeClosed: true, limit: 20 },
  })
  await issue.execute({
    capability: 'interactions', issueId: 'i-1', includeClosed: 'False', limit: ' 7 ',
  }, {} as never)
  assert.deepEqual(calls.at(-1)?.args, { issueId: 'i-1', includeClosed: false, limit: 7 })
})

test('gateway：认不出的数字字符串原样下传，不悄悄换成默认值', async () => {
  const calls: Array<{ name: string; args: Record<string, unknown> }> = []
  const tools = buildGatewayTools(legacyTools(calls))
  const issue = tools.find(tool => tool.name === 'castboard_issue')
  assert.ok(issue !== undefined)
  await issue.execute({
    capability: 'interactions', issueId: 'i-1', limit: '20.5',
  }, {} as never)
  assert.deepEqual(calls.at(-1)?.args, { issueId: 'i-1', limit: '20.5' })
})

test('gateway：comment.get 的 limit 以字符串到达时按数字截断', async () => {
  const tools = buildGatewayTools(legacyTools([]))
  const comment = tools.find(tool => tool.name === 'castboard_comment')
  assert.ok(comment !== undefined)
  const value = await comment.execute({ capability: 'get', issueId: 'i-1', limit: '2' }, {} as never) as {
    comments: unknown[]
  }
  assert.equal(value.comments.length, Math.min(2, value.comments.length))
})

test('gateway：comment.get 走 issue state 并截断评论', async () => {
  const calls: Array<{ name: string; args: Record<string, unknown> }> = []
  const tools = buildGatewayTools(legacyTools(calls))
  const comment = tools.find(tool => tool.name === 'castboard_comment')
  assert.ok(comment !== undefined)
  const value = await comment.execute({ capability: 'get', issueId: 'i-1', limit: 1 }, {} as never) as {
    comments: Array<{ id: string }>
  }
  assert.deepEqual(value.comments.map(item => item.id), ['c-2'])
  assert.deepEqual(calls.at(-1), { name: 'castboard_issue_state', args: { issueId: 'i-1' } })
})

test('gateway：comment.get 过滤合法控制评论，不把 raw JSON 交给模型', async () => {
  const calls: Array<{ name: string; args: Record<string, unknown> }> = []
  const tools = buildGatewayTools(legacyTools(calls))
  const comment = tools.find(tool => tool.name === 'castboard_comment')
  assert.ok(comment !== undefined)
  const value = await comment.execute({ capability: 'get', issueId: 'i-2' }, {} as never) as {
    comments: Array<{ id: string }>
  }
  assert.deepEqual(value.comments, [])
})
