/**
 * Four capability gateways over the domain tool handlers.
 *
 * Domain definitions stay as the implementation layer. Gateways reuse their
 * execute/render functions, strip the gateway-only `capability` key, and adapt
 * the outputs that moved (comments out of task/issue reads).
 *
 * @module dsh-magica-castboard/host/tools/gateway
 */
import type { ToolDefinition as HostToolDefinition } from '@deepseek-ai/dsh-tools'

import { decodeInteraction, isInteractionComment } from '../../shared/interaction-protocol.ts'
import type { ToolDefinition as HandlerDefinition } from './shared.ts'
import {
  CASTBOARD_COMMENT_DESCRIPTION,
  CASTBOARD_COMMENT_SCHEMA,
  CASTBOARD_ISSUE_DESCRIPTION,
  CASTBOARD_ISSUE_SCHEMA,
  CASTBOARD_TASK_DESCRIPTION,
  CASTBOARD_TASK_SCHEMA,
  CASTBOARD_TEAMWORK_DESCRIPTION,
  CASTBOARD_TEAMWORK_SCHEMA,
} from './gateway-schema.ts'

type Args = Record<string, unknown>

interface GatewayCapability {
  readonly capability: string
  readonly handler: string
  readonly rename?: Readonly<Record<string, string>>
  readonly stripComments?: boolean
}

interface GatewaySpec {
  readonly name: string
  readonly description: string
  readonly parameters: Record<string, unknown>
  readonly capabilities: readonly GatewayCapability[]
}

const TASK_CAPABILITIES: readonly GatewayCapability[] = [
  { capability: 'list', handler: 'castboard_list' },
  { capability: 'get', handler: 'castboard_get', rename: { taskId: 'id' } },
  { capability: 'move', handler: 'castboard_move', rename: { taskId: 'id' } },
  { capability: 'report', handler: 'castboard_execution_report' },
  { capability: 'checklist', handler: 'castboard_checklist', rename: { taskId: 'id' } },
]

const ISSUE_CAPABILITIES: readonly GatewayCapability[] = [
  { capability: 'help', handler: 'castboard_issues_help' },
  { capability: 'create', handler: 'castboard_issues_create' },
  { capability: 'state', handler: 'castboard_issue_state', stripComments: true },
  { capability: 'links', handler: 'castboard_issue_links' },
  { capability: 'interactions', handler: 'castboard_interactions_list' },
  { capability: 'answer_interaction', handler: 'castboard_interaction_answer' },
  { capability: 'convert', handler: 'castboard_issue_task' },
]

const TEAMWORK_CAPABILITIES: readonly GatewayCapability[] = [
  { capability: 'groups', handler: 'castboard_issue_groups' },
  { capability: 'group_members', handler: 'castboard_issue_group_members' },
  { capability: 'devices', handler: 'castboard_issue_devices' },
  { capability: 'workspaces', handler: 'castboard_issue_workspaces' },
]

const COMMENT_CAPABILITIES: readonly GatewayCapability[] = [
  { capability: 'get', handler: 'castboard_issue_state' },
  { capability: 'add', handler: 'castboard_issue_comment_add' },
]

const GATEWAYS: readonly GatewaySpec[] = [
  {
    name: 'castboard_task',
    description: CASTBOARD_TASK_DESCRIPTION,
    parameters: CASTBOARD_TASK_SCHEMA,
    capabilities: TASK_CAPABILITIES,
  },
  {
    name: 'castboard_issue',
    description: CASTBOARD_ISSUE_DESCRIPTION,
    parameters: CASTBOARD_ISSUE_SCHEMA,
    capabilities: ISSUE_CAPABILITIES,
  },
  {
    name: 'castboard_teamwork',
    description: CASTBOARD_TEAMWORK_DESCRIPTION,
    parameters: CASTBOARD_TEAMWORK_SCHEMA,
    capabilities: TEAMWORK_CAPABILITIES,
  },
  {
    name: 'castboard_comment',
    description: CASTBOARD_COMMENT_DESCRIPTION,
    parameters: CASTBOARD_COMMENT_SCHEMA,
    capabilities: COMMENT_CAPABILITIES,
  },
]

function argsOf(raw: unknown): Args {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('arguments must be an object')
  }
  return raw as Args
}

function capabilityOf(args: Args): string {
  const value = args.capability
  if (typeof value !== 'string' || value === '') throw new Error('capability is required')
  return value
}

/** 顶层数组参数：schema 允许它们以 JSON 字符串到达，由 `decodeArrayArg` 解回数组。 */
const STRINGIFIED_ARRAY_ARGS = ['issues', 'changedFiles', 'checks', 'artifacts'] as const

/**
 * 模型偶尔把数组参数序列化成 JSON 字符串（`issues: "[{…}]"`）。
 *
 * schema 侧已放行字符串形态，这里负责解码；解不出来就原样交给下游，让它报真正的错误。
 */
function decodeArrayArg(args: Args, key: string): Args {
  const value = args[key]
  if (typeof value !== 'string') return args
  try {
    const parsed: unknown = JSON.parse(value)
    return Array.isArray(parsed) ? { ...args, [key]: parsed } : args
  } catch {
    return args
  }
}

/**
 * Scalar parameters that may arrive as strings (`includeClosed: "true"`, `limit: "20"`).
 *
 * The schema admits the string form so DSH's argument validation passes; the values are
 * converted here so handlers always receive a real boolean or number.
 */
const SCALAR_ARGS = {
  includeTrashed: 'boolean',
  archiveSessions: 'boolean',
  includeClosed: 'boolean',
  limit: 'integer',
} as const

/** Accepted spellings of a boolean argument, case-insensitive. */
const TRUE_WORDS = new Set(['true'])
const FALSE_WORDS = new Set(['false'])

/**
 * Convert one scalar argument from its string form to its declared type.
 *
 * An unrecognised string is left untouched, so the handler reports the real problem
 * instead of the gateway silently substituting a default.
 */
function coerceScalarArg(args: Args, key: string, type: 'boolean' | 'integer'): Args {
  const value = args[key]
  if (typeof value !== 'string') return args
  const text = value.trim()
  if (type === 'boolean') {
    const word = text.toLowerCase()
    if (TRUE_WORDS.has(word)) return { ...args, [key]: true }
    if (FALSE_WORDS.has(word)) return { ...args, [key]: false }
    return args
  }
  return /^\d+$/.test(text) ? { ...args, [key]: Number(text) } : args
}

function handlerArgs(args: Args, rename: Readonly<Record<string, string>> | undefined): Args {
  const { capability: _capability, ...rest } = args
  if (rename === undefined) return rest
  const out: Args = {}
  for (const [key, value] of Object.entries(rest)) out[rename[key] ?? key] = value
  return out
}

function commentRead(value: unknown, limit: unknown): unknown {
  const record = value !== null && typeof value === 'object' ? value as Record<string, unknown> : {}
  const all = Array.isArray(record.comments) ? record.comments : []
  const max = typeof limit === 'number' && Number.isFinite(limit)
    ? Math.max(1, Math.min(200, Math.floor(limit)))
    : 50
  const visible = all.filter(row => {
    if (typeof row !== 'object' || row === null) return true
    const comment = row as { authorType?: string; body?: unknown }
    if (typeof comment.body !== 'string') return true
    if (!isInteractionComment({ authorType: comment.authorType, body: comment.body })) return true
    const decoded = decodeInteraction(comment.body)
    // Malformed control-like comments are text (parse-failure fallback); valid/unsupported
    // ones are represented by `castboard_issue interactions`, not raw JSON here.
    return !decoded.ok && decoded.reason === 'malformed'
  })
  return { comments: visible.slice(-max), attachments: record.attachments ?? [] }
}

function stripComments(value: unknown): unknown {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return value
  const record = { ...(value as Record<string, unknown>) }
  delete record.comments
  return record
}

function genericRender(value: unknown): Array<{ type: 'text'; text: string }> {
  return [{ type: 'text', text: JSON.stringify(value, null, 2) }]
}

/**
 * Build the four registered gateways from the domain tool definitions.
 *
 * @param handlers - Complete domain tool set; it is not exposed as-is.
 * @returns Four raw DSH tool definitions.
 */
export function buildGatewayTools(handlers: readonly HandlerDefinition[]): readonly HostToolDefinition[] {
  const byName = new Map(handlers.map(item => [item.name, item]))

  return GATEWAYS.map((gateway): HostToolDefinition => {
    const selected = new Map(gateway.capabilities.map(item => [item.capability, item]))

    return {
      name: gateway.name,
      description: gateway.description,
      parameters: gateway.parameters as never,
      output: {
        schema: {} as never,
        render: (rawArgs, value) => {
          const args = rawArgs as Args
          const capability = selected.get(capabilityOf(args))
          if (capability === undefined) return genericRender(value)
          if (gateway.name === 'castboard_comment' && capability.capability === 'get') return genericRender(value)
          const target = byName.get(capability.handler)
          if (target === undefined) return genericRender(value)
          const render = target.output.render as unknown as (args: unknown, value: unknown) => unknown
          return render(args, value) as never
        },
      },
      async execute(rawArgs, exec) {
        // Arrays may arrive as JSON strings and scalars as strings; decode what can be
        // decoded and pass the rest through so the handler reports the real error.
        const decodedArrays = STRINGIFIED_ARRAY_ARGS.reduce((current, key) => decodeArrayArg(current, key), argsOf(rawArgs))
        const args = (Object.keys(SCALAR_ARGS) as Array<keyof typeof SCALAR_ARGS>)
          .reduce((current, key) => coerceScalarArg(current, key, SCALAR_ARGS[key]), decodedArrays)
        const capability = selected.get(capabilityOf(args))
        if (capability === undefined) throw new Error(`unsupported capability: ${capabilityOf(args)}`)
        if (gateway.name === 'castboard_comment' && capability.capability === 'get') {
          const target = byName.get(capability.handler)
          if (target === undefined) throw new Error('comment state handler is unavailable')
          const state = await target.execute({ issueId: args.issueId }, exec)
          return commentRead(state, args.limit) as never
        }
        const target = byName.get(capability.handler)
        if (target === undefined) throw new Error(`handler unavailable: ${capability.handler}`)
        const value = await target.execute(handlerArgs(args, capability.rename), exec)
        return (capability.stripComments === true ? stripComments(value) : value) as never
      },
    } as HostToolDefinition
  })
}
