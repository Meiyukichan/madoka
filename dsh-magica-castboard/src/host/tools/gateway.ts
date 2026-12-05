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

/** Convert one scalar argument from its string form to its declared type. */
function coerceScalarValue(value: unknown, type: 'boolean' | 'integer'): unknown {
  if (typeof value !== 'string') return value
  const text = value.trim()
  if (type === 'boolean') {
    // The schema admits the common spellings; match any casing so "True" also lands.
    const word = text.toLowerCase()
    if (word === 'true') return true
    if (word === 'false') return false
    return value
  }
  return /^\d+$/.test(text) ? Number(text) : value
}

/** Parse one string that should have been an array; anything else is returned unchanged. */
function decodeArrayValue(value: unknown): unknown {
  if (typeof value !== 'string') return value
  try {
    const parsed: unknown = JSON.parse(value)
    return Array.isArray(parsed) ? parsed : value
  } catch {
    return value
  }
}

/**
 * The schema node that carries a value's real shape.
 *
 * A field may be declared as alternatives (`oneOf: [array, string]`) because the loose
 * string form is what models sometimes emit. The string alternative is only a fallback, so
 * the structure lives in the other one; return that, or the node itself when there is no
 * alternative.
 *
 * @param node - One schema node.
 * @returns The node with `type` / `items` / `properties`, never the string fallback.
 */
function typedNodeOf(node: Record<string, unknown>): Record<string, unknown> {
  if (!Array.isArray(node.oneOf)) return node
  const option = (node.oneOf as unknown[]).find(candidate => candidate !== null && typeof candidate === 'object'
    && (candidate as { type?: unknown }).type !== 'string')
  if (option === undefined) return {}
  const next = option as Record<string, unknown>
  // Nested `oneOf` — `integer()` and `boolean()` are themselves "value or string" pairs — must
  // be unwrapped too, otherwise the node has no `type` and its string form is never converted.
  return Array.isArray(next.oneOf) ? typedNodeOf(next) : next
}

/**
 * Normalise model-generated arguments against the schema that describes them.
 *
 * So that a small slip by the model does not fail the whole call, every gateway schema
 * declares arrays as "array or JSON string" and booleans / integers as "value or string".
 * This walk turns those string forms into the real values, driven by the schema itself
 * rather than a hand-kept list of field names, so a field added later is covered
 * automatically.
 *
 * Anything that cannot be converted is left exactly as it arrived, so the handler
 * reports the real problem instead of the gateway inventing a default.
 *
 * @param schema - The parameter schema for this position.
 * @param value - The argument value at this position.
 * @returns The normalised value.
 */
function coerceArgs(schema: unknown, value: unknown): unknown {
  const node = (schema !== null && typeof schema === 'object' ? schema : {}) as Record<string, unknown>
  const typed = typedNodeOf(node)
  if (Array.isArray(value)) return value.map(item => coerceArgs(typed.items, item))
  if (value !== null && typeof value === 'object') {
    const properties = (typed.properties ?? {}) as Record<string, unknown>
    return Object.fromEntries(Object.entries(value as Record<string, unknown>)
      .map(([key, item]) => [key, coerceArgs(properties[key], item)]))
  }
  if (typed.type === 'array') {
    const decoded = decodeArrayValue(value)
    // A parsed array is still unvisited: its elements may hold their own string forms.
    return decoded === value ? value : coerceArgs(typed, decoded)
  }
  if (typed.type === 'boolean' || typed.type === 'integer') return coerceScalarValue(value, typed.type)
  return value
}

/**
 * The schema branch that applies to one capability.
 *
 * A gateway schema is `oneOf` over its capabilities, and each branch holds the real
 * parameter definitions under `properties`. Conversion must start from that branch;
 * starting from the root would treat the list of branches as alternatives for one value.
 *
 * @param schema - The gateway parameter schema.
 * @param capability - The capability the call selected.
 * @returns The branch schema, or undefined when the capability is unknown.
 */
function branchOf(schema: unknown, capability: string): unknown {
  const root = (schema !== null && typeof schema === 'object' ? schema : {}) as { oneOf?: unknown }
  if (!Array.isArray(root.oneOf)) return undefined
  return root.oneOf.find(branch => {
    const properties = (branch as { properties?: Record<string, unknown> } | null)?.properties
    const declared = (properties?.capability as { enum?: unknown } | undefined)?.enum
    return Array.isArray(declared) && declared.includes(capability)
  })
}

/**
 * Field names the model writes in place of the real one. A wrong name used to reach the
 * handler as a missing value, and for `decision` that made an approval look accepted
 * while the sandbox request stayed pending.
 */
const ARG_ALIASES: Readonly<Record<string, Readonly<Record<string, string>>>> = {
  answer_interaction: { permission: 'decision' },
}

/** Apply the aliases of one capability: `permission` on answer_interaction means `decision`. */
function applyArgAliases(capability: string, args: Args): Args {
  const aliases = ARG_ALIASES[capability]
  if (aliases === undefined) return args
  const out = { ...args }
  for (const [wrong, right] of Object.entries(aliases)) {
    if (out[wrong] === undefined) continue
    // Both names given: one of them would be ignored silently, so refuse instead of guessing.
    if (out[right] !== undefined && out[right] !== out[wrong]) {
      throw new Error(`pass either ${right} or ${wrong}, not both with different values`)
    }
    out[right] = out[wrong]
    delete out[wrong]
  }
  return out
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
  // `commentsSource` describes where the rows came from (local vs shared library) — internal
  // plumbing the model has no use for, and noise in every receipt.
  const { comments: _comments, commentsSource: _source, ...rest } = value as Record<string, unknown>
  return rest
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
        // The capability decides which schema branch applies, so read it first; it is a
        // plain string and needs no conversion.
        const raw = argsOf(rawArgs)
        const capabilityName = capabilityOf(raw)
        // A field the model named wrongly (`permission` for `decision`) is corrected
        // before conversion, so the converted value lands on the right field.
        const aliased = applyArgAliases(capabilityName, raw)
        // The schema admits the loose forms models actually emit (array-as-JSON-string,
        // "true", "20"); convert them to real values, starting from the branch this
        // capability selected. Anything unconvertible is left as received so the handler
        // reports the real error — the handler is a `defineTool` and validates the arguments
        // it is given, which is where the per-field rules live.
        const args = coerceArgs(branchOf(gateway.parameters, capabilityName), aliased) as Args
        const capability = selected.get(capabilityName)
        if (capability === undefined) throw new Error(`unsupported capability: ${capabilityName}`)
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
