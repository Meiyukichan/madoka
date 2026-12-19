/**
 * Tool spec for `imp_response`: **does not depend on the `@deepseek-ai/dsh-tools` runtime**,
 * so unit tests need not install all 10 baseline peers; the registration side is in
 * `imp-response-register.ts`.
 *
 * The description deliberately carries a condition ("only available in sessions injected with imp
 * persona") because the tool is globally visible; the absolute "text outside the tool is never
 * delivered" is written only in the protocol (§6.6).
 *
 * @module dsh-magica-castboard/host/imp/tools/imp-response
 */
import type { ImpDeliveryResult, ImpOutboundMessage } from '../messages/types.ts'

export interface ImpResponseToolDeps {
  /** Find the deliverer by sessionId and send the message to the platform. */
  respond(sessionId: string, message: ImpOutboundMessage): Promise<ImpDeliveryResult>
}

/** Tool spec: fields correspond one-to-one with `defineTool` arguments. */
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

/** Extract sessionId from the tool execution context (same convention as castboard). */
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
