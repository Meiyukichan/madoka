/**
 * `imp_response` 的工具规格：**不依赖 `@deepseek-ai/dsh-tools` 的运行时**，
 * 这样单测不必把 10 个基线 peer 都装一遍；注册侧在 `imp-response-register.ts`。
 *
 * 描述里刻意带条件（"只有注入 imp persona 的会话才可用"），因为工具是全局可见的；
 * 绝对式的"工具外文本一定不送达"只写在 protocol 里（§6.6）。
 *
 * @module dsh-magica-castboard/host/imp/tools/imp-response
 */
import type { ImpDeliveryResult, ImpOutboundMessage } from '../messages/types.ts'

export interface ImpResponseToolDeps {
  /** 由 sessionId 找到投递器并把消息送到平台。 */
  respond(sessionId: string, message: ImpOutboundMessage): Promise<ImpDeliveryResult>
}

/** 工具规格：字段与 `defineTool` 的入参一一对应。 */
export interface ImpResponseSpec {
  readonly name: string
  readonly description: string
  readonly parameters: Record<string, unknown>
  readonly output: {
    readonly schema: { readonly type: 'json' }
    render(args: unknown, value: unknown): Array<{ type: 'text'; text: string }>
  }
  readonly timeoutMs: number
  execute(
    args: { text: string; attachments?: string[]; silent?: boolean; remember?: boolean; at?: string },
    exec: unknown,
  ): Promise<ImpDeliveryResult>
}

/** 从工具执行上下文里取 sessionId（与 castboard 同一个约定）。 */
export function sessionIdOf(exec: unknown): string | undefined {
  const direct = (exec as { sessionId?: unknown } | undefined)?.sessionId
  if (typeof direct === 'string' && direct !== '') return direct
  const agent = (exec as { agent?: { session?: { id?: unknown } } } | undefined)?.agent
  const id = agent?.session?.id
  return typeof id === 'string' && id !== '' ? id : undefined
}

export function buildImpResponseSpec(deps: ImpResponseToolDeps): ImpResponseSpec {
  return {
    name: 'imp_response',
    description: [
      'Send the final reply to the user in the current IMP conversation.',
      'Call it only when the imp persona context has been injected into this session; outside an IMP conversation the tool has no meaning.',
      'Keep it short; you may call it several times in one turn (e.g. acknowledge first, then the result).',
      'Use silent:true when this turn needs no reply at all.',
    ].join(' '),
    parameters: {
      text: { type: 'string', required: true, description: 'Reply body, sent verbatim as plain text.' },
      attachments: {
        type: 'array',
        items: { type: 'string' },
        description: 'Absolute paths of images or files to send, at most 10; must stay inside your library directory.',
      },
      silent: { type: 'boolean', description: 'true = send nothing this turn.' },
      remember: {
        type: 'boolean',
        description: 'true = keep this reply: after a context compaction it is re-injected into this session so you still know what you told the user (default false). This is session memory, not a library note.',
      },
      at: {
        type: 'string',
        description: 'Optional @ target for group chats: an open_id or "all"; the platform adapter turns it into a mention. Usually omit.',
      },
    },
    output: {
      schema: { type: 'json' },
      render: (_args, value) => [{ type: 'text', text: renderText(value) }],
    },
    timeoutMs: 30_000,
    async execute(args, exec) {
      const sessionId = sessionIdOf(exec)
      if (sessionId === undefined) return { ok: false, error: 'no-session' }

      const attachments = Array.isArray(args.attachments)
        ? args.attachments.filter((item): item is string => typeof item === 'string' && item.trim() !== '')
        : []
      if (attachments.length > 10) return { ok: false, error: 'attachment-limited' }

      const at = typeof args.at === 'string' ? args.at.trim() : ''
      return await deps.respond(sessionId, {
        text: args.text,
        ...(attachments.length > 0 ? { attachments } : {}),
        ...(args.silent === true ? { silent: true } : {}),
        ...(args.remember === true ? { remember: true } : {}),
        ...(at === '' ? {} : { at }),
      })
    },
  }
}

function renderText(value: unknown): string {
  const result = value as { ok?: unknown; deliveredTo?: unknown; error?: unknown }
  if (result.ok === true) {
    return result.deliveredTo === undefined
      ? 'Sent to the user.'
      : `Sent to the user (receipt ${String(result.deliveredTo)}).`
  }
  return `Send failed: ${typeof result.error === 'string' ? result.error : 'unknown reason'}`
}
