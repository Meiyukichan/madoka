/**
 * Tool spec for `imp_note` (pure data; does not import dsh-tools).
 *
 * The tool runs in the host process; its disk writes bypass the sandbox and need no approval —
 * this is the only channel that lets a read-only brain take notes. It **only appends one line to
 * the queue** and writes no library documents.
 *
 * @module dsh-magica-castboard/host/imp/tools/imp-note
 */
import type { ImpNoteEntry } from '../notes/schema.ts'

export interface ImpNoteRoute {
  readonly appId: string
  readonly trackId?: string
  readonly issueId?: string
}

export interface ImpNoteToolDeps {
  /** sessionId → assistant; returns undefined when unavailable (the tool reports no-session). */
  resolveSession(sessionId: string): ImpNoteRoute | undefined
  /** Whether the channel applies to the assistant (filtered by template at runtime). */
  isChannelAllowed(channel: string, appId: string): boolean
  /** Append to the queue. */
  append(input: { appId: string; entry: ImpNoteEntry }): { ok: boolean; error?: string }
  /** Channel lines in the tool description (three defaults + registered custom channels). */
  channelLines(): readonly string[]
  readonly now?: () => number
}

export interface ImpNoteSpec {
  readonly name: string
  readonly description: string
  readonly parameters: Record<string, unknown>
  readonly output: {
    readonly schema: { readonly type: 'json' }
    render(args: unknown, value: unknown): Array<{ type: 'text'; text: string }>
  }
  readonly timeoutMs: number
  execute(args: Record<string, unknown>, exec: unknown): Promise<{ ok: boolean; channel?: string; error?: string }>
}

export const NOTE_BASE_DESCRIPTION = [
  "Record a note into the assistant's libraries; a resident curator distills the queue into documents later.",
  'Call it only when the imp persona context has been injected into this session.',
  'One channel per call:',
  '- persona: durable self — character, discipline, goals, places, relationships',
  '- skill: skills, MCP servers, workflows, and tools the user prefers you to use, and how to invoke them',
  '- memory: what happened, the outcome, mistakes, and lessons for next time',
  '(custom channels add their own lines below)',
].join('\n')

/** Extract sessionId from the tool execution context (same convention as imp_response). */
export function noteSessionIdOf(exec: unknown): string | undefined {
  const direct = (exec as { sessionId?: unknown } | undefined)?.sessionId
  if (typeof direct === 'string' && direct !== '') return direct
  const agent = (exec as { agent?: { session?: { id?: unknown } } } | undefined)?.agent
  const id = agent?.session?.id
  return typeof id === 'string' && id !== '' ? id : undefined
}

export function buildImpNoteSpec(deps: ImpNoteToolDeps): ImpNoteSpec {
  const now = deps.now ?? (() => Date.now())
  return {
    name: 'imp_note',
    description: [NOTE_BASE_DESCRIPTION, ...deps.channelLines()].join('\n'),
    parameters: {
      channel: { type: 'string', required: true, description: 'One channel per call; see the description.' },
      kind: {
        type: 'string',
        required: true,
        description: 'task / reflection / person / trait / skill',
      },
      outcome: { type: 'string', description: 'done / partial / failed (task notes).' },
      who: { type: 'string', description: 'People involved, as "name/account".' },
      what_done: { type: 'string', description: 'What was done, one or two sentences.' },
      errors: { type: 'string', description: 'What went wrong, if anything.' },
      reflection: { type: 'string', description: 'What to do differently next time.' },
      self_note: { type: 'string', description: 'Durable trait or habit worth keeping about yourself.' },
      people: { type: 'string', description: 'Durable impression of a person or group.' },
      goal: { type: 'string', description: 'Goal change: started / progressed / done / dropped.' },
      skill: {
        type: 'object',
        additionalProperties: true,
        properties: {
          action: { type: 'string', description: 'add / update / remove' },
          id: { type: 'string' },
          label: { type: 'string' },
          path: { type: 'string' },
          summary: { type: 'string' },
        },
      },
    },
    output: {
      schema: { type: 'json' },
      render: (_args, value) => [{ type: 'text', text: renderNoteResult(value) }],
    },
    timeoutMs: 5_000,
    async execute(args, exec) {
      const sessionId = noteSessionIdOf(exec)
      if (sessionId === undefined) return { ok: false, error: 'no-session' }
      const route = deps.resolveSession(sessionId)
      if (route === undefined) return { ok: false, error: 'no-session' }

      const channel = typeof args.channel === 'string' ? args.channel.trim() : ''
      if (channel === '') return { ok: false, error: 'channel-unknown' }
      if (!deps.isChannelAllowed(channel, route.appId)) return { ok: false, error: 'channel-not-for-template' }

      const kind = typeof args.kind === 'string' ? args.kind.trim() : ''
      if (!KINDS.has(kind)) return { ok: false, error: 'kind-invalid' }

      const entry: ImpNoteEntry = {
        at: new Date(now()).toISOString(),
        channel,
        kind: kind as ImpNoteEntry['kind'],
        appId: route.appId,
        ...(route.trackId === undefined ? {} : { trackId: route.trackId }),
        ...(route.issueId === undefined ? {} : { issueId: route.issueId }),
        ...text(args, 'outcome', ['done', 'partial', 'failed']),
        ...text(args, 'who'),
        ...text(args, 'what_done'),
        ...text(args, 'errors'),
        ...text(args, 'reflection'),
        ...text(args, 'self_note'),
        ...text(args, 'people'),
        ...text(args, 'goal'),
        ...skill(args),
      } as ImpNoteEntry

      const appended = deps.append({ appId: route.appId, entry })
      return appended.ok ? { ok: true, channel } : { ok: false, error: appended.error ?? 'queue-write-failed' }
    },
  }
}

const KINDS = new Set(['task', 'reflection', 'person', 'trait', 'skill'])

function text(args: Record<string, unknown>, key: string, allowed?: readonly string[]): Record<string, string> {
  const raw = args[key]
  if (typeof raw !== 'string') return {}
  const value = raw.trim()
  if (value === '') return {}
  if (allowed !== undefined && !allowed.includes(value)) return {}
  return { [key]: value }
}

function skill(args: Record<string, unknown>): { skill?: ImpNoteEntry['skill'] } {
  const raw = args['skill']
  if (typeof raw !== 'object' || raw === null) return {}
  const value = raw as Record<string, unknown>
  const action = typeof value['action'] === 'string' ? value['action'] : ''
  if (!['add', 'update', 'remove'].includes(action)) return {}
  const out: Record<string, string> = { action }
  for (const key of ['id', 'label', 'path', 'summary']) {
    const item = value[key]
    if (typeof item === 'string' && item.trim() !== '') out[key] = item.trim()
  }
  return { skill: out as unknown as ImpNoteEntry['skill'] }
}

function renderNoteResult(value: unknown): string {
  const result = value as { ok?: unknown; channel?: unknown; error?: unknown }
  if (result.ok === true) {
    return `Queued for ${String(result.channel ?? 'channel')}; it will be distilled into the library later.`
  }
  return `Recording failed: ${typeof result.error === 'string' ? result.error : 'unknown reason'}`
}
