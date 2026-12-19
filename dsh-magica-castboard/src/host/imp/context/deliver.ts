/**
 * Queues named context for the session's **next entered step**.
 *
 * This is tier ③ of dsh's three capabilities, plugin context messages: ordinary history
 * messages shown in the GUI as a "context injection · <source.kind>" row. Compaction shadows
 * them, so they have to be re-injected.
 *
 * It is chosen for assistant sessions because imp does not create the session and this is the
 * only tier that can intervene at runtime; tier ① (`systemPrompt.section`) must be registered
 * by whoever creates the session and is invisible in the UI.
 *
 * The implementation follows the legacy chat platform's `installContextDelivery`: register
 * with `prepend: true` on the **agent-scoped** `agent/pre-step` waterfall and append after
 * `await next()`, so these land after the skill-catalog / runtime-context / castboard protocol
 * and become the last messages the model sees.
 *
 * @module dsh-magica-castboard/host/imp/context/deliver
 */
import { randomUUID } from 'node:crypto'

/** One named entry to inject. */
export interface DeliveryEntry {
  readonly name: string
  readonly text: string
  readonly form?: 'instructions'
  readonly order?: number
}

/** A plugin context message consumed by `agent/pre-step` (shape aligned with spellbook's `MessageSourceMap`). */
export interface PluginContextMessage {
  readonly id: string
  readonly role: 'user'
  readonly content: readonly { readonly type: 'text'; readonly text: string }[]
  readonly source: {
    readonly kind: string
    readonly form: 'snapshot'
    readonly sections: readonly { readonly name: string; readonly text: string }[]
  }
}

export interface PreStepDecision {
  readonly kind?: string
  readonly messages?: readonly unknown[]
}

export type PreStepListener = (payload: unknown, next: () => Promise<PreStepDecision>) => Promise<PreStepDecision>

/** Narrow face of the host agent: only its scoped ctx is needed. */
export interface AgentScope {
  readonly ctx?: {
    readonly on?: (name: string, listener: PreStepListener, options?: { prepend?: boolean }) => (() => void) | undefined
  }
}

export interface DeliveryHandle {
  /** Append a batch of messages for the next step to consume. */
  push(entries: readonly DeliveryEntry[]): void
  /**
   * Decide once, just before the **first entered step**, whether to inject again.
   *
   * It is not computed at `attach` time because the test is whether the session history
   * already contains a `source.kind` with the same name, and the context handed in at
   * session creation often is not in the history snapshot yet at `attach`. The test then
   * always says "absent" and the same session receives it twice (observed: once on the first
   * turn and again after the first tool call). Moving it to just before the first step makes
   * that batch part of the step's input, so the test is accurate. The decision runs once.
   *
   * @param decide - Returns the entries to inject this batch (empty array = inject nothing).
   */
  ensure(decide: () => readonly DeliveryEntry[]): void
  /** Whether any messages remain unconsumed. */
  pending(): boolean
  dispose(): void
}

/** One entry → one message: `source.kind` is the section name, and same-named snapshots semantically supersede each other. */
export function toContextMessage(entry: DeliveryEntry, id: string): PluginContextMessage {
  return {
    id,
    role: 'user',
    content: [{ type: 'text', text: entry.text }],
    source: {
      kind: entry.name,
      form: 'snapshot',
      sections: [{ name: entry.name, text: entry.text }],
    },
  }
}

/** Build a batch of fresh messages (each re-injection needs new ids; old objects cannot be reused). */
export function buildContextMessages(entries: readonly DeliveryEntry[]): PluginContextMessage[] {
  return entries.map(entry => toContextMessage(entry, randomUUID()))
}

/**
 * Install a persistent delivery handle on the agent scope.
 *
 * @param agentCtx - The session's agent-scoped ctx (must have `on`).
 * @param initial - Messages for the first batch.
 * @returns Delivery handle (push / pending / dispose).
 */
export function installContextDelivery(
  agentCtx: unknown,
  initial: readonly PluginContextMessage[] = [],
): DeliveryHandle {
  let pending: PluginContextMessage[] = [...initial]
  let decide: (() => readonly DeliveryEntry[]) | undefined
  const scope = agentCtx as {
    on?: (name: string, listener: PreStepListener, options?: { prepend?: boolean }) => (() => void) | undefined
  } | undefined

  const listener: PreStepListener = async (_payload, next) => {
    const decision: PreStepDecision = await next()
    // The decision runs after `next()` and before pending is consumed: by then the batch handed in at session creation is in history.
    if (decide !== undefined) {
      const pick = decide
      decide = undefined
      try {
        const entries = pick()
        if (entries.length > 0) pending.push(...buildContextMessages(entries))
      } catch {
        // A decision error only affects whether to re-inject; it must not break this step.
      }
    }
    if (pending.length === 0) return decision
    // This step did not really enter (reject): keep the messages for the next step.
    if (decision.kind === 'reject') return decision
    const batch = pending
    pending = []
    return { ...decision, messages: [...(decision.messages ?? []), ...batch] }
  }

  const off = scope?.on?.('agent/pre-step', listener, { prepend: true })

  return {
    push(entries) {
      if (entries.length > 0) pending.push(...buildContextMessages(entries))
    },
    ensure(pick) {
      decide = pick
    },
    pending: () => pending.length > 0 || decide !== undefined,
    dispose() {
      pending = []
      decide = undefined
      try {
        off?.()
      } catch {
        // The agent scope may already be torn down
      }
    },
  }
}
