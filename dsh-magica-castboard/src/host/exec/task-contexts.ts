/**
 * Registry for external plugins to add named context to **formal task sessions**.
 *
 * It follows exactly the same path as castboard's own `castboard-task-protocol` /
 * `castboard-task-context`: the `NamedContext[]` produced by `buildContexts()` is handed to
 * the agent through `StartSessionOptions.context`, so the session has it from the first turn
 * (shown as a "context injection" row in the GUI) and the host reassembles it after compaction.
 *
 * Providers (for example `dsh-magica-imp`) register through the castboard service's
 * `contexts.register()`; a provider is called synchronously at session creation and returns
 * the entries to append to that session.
 *
 * @module dsh-magica-castboard/host/exec/task-contexts
 */

/** One named context, same shape as `NamedContext` in `task-context.ts`. */
export interface TaskContextEntry {
  readonly name: string
  readonly text: string
  readonly form?: 'snapshot' | 'instructions' | 'notice'
  readonly summary?: string
}

/** Provider input: the task for which the session is being created and its issue, if any. */
export interface TaskContextInput {
  readonly task: { readonly id: string; readonly title?: string; readonly workspaceId?: string }
  readonly issueId?: string
}

/** External provider: returns the context entries to append to this session (may be empty). */
export type TaskContextProvider = (input: TaskContextInput) => readonly TaskContextEntry[]

/** Face exposed through the `castboard` service. */
export interface TaskContextFace {
  register(provider: TaskContextProvider): () => void
}

export class TaskContextRegistry {
  private readonly providers = new Set<TaskContextProvider>()

  get size(): number {
    return this.providers.size
  }

  register(provider: TaskContextProvider): () => void {
    this.providers.add(provider)
    return () => {
      this.providers.delete(provider)
    }
  }

  /**
   * Collect the entries to append to this session in registration order, skipping duplicate
   * names (castboard's own entries take priority). A provider that throws only skips itself;
   * session creation must never fail because of it.
   */
  collect(
    input: TaskContextInput,
    taken: readonly string[] = [],
    log?: (level: 'warn', event: string, detail: string) => void,
  ): readonly TaskContextEntry[] {
    const seen = new Set(taken)
    const entries: TaskContextEntry[] = []
    for (const provider of this.providers) {
      let produced: readonly TaskContextEntry[] = []
      try {
        produced = provider(input)
      } catch (error) {
        log?.('warn', 'task-context-provider-failed', error instanceof Error ? error.message : String(error))
        continue
      }
      for (const entry of produced) {
        if (entry.name === '' || entry.text === '' || seen.has(entry.name)) continue
        seen.add(entry.name)
        entries.push(entry)
      }
    }
    return entries
  }

  face(): TaskContextFace {
    return { register: provider => this.register(provider) }
  }
}

/**
 * The second leg for the same content: a **system prompt section**.
 *
 * First-turn named context only lives in session history, so it disappears when the system
 * prompt is rebuilt (compaction, formatting changes); a section belongs to the system prompt
 * itself and comes back automatically. castboard's own work-session uses the same two legs
 * (named context + agent-scoped section); this adds that second leg to formal sessions.
 */
export interface TaskPromptSection {
  readonly name: string
  readonly text: string
  readonly order?: number
}

export type TaskSectionProvider = (input: TaskContextInput) => readonly TaskPromptSection[]

export interface TaskSectionFace {
  register(provider: TaskSectionProvider): () => void
}

export class TaskSectionRegistry {
  private readonly providers = new Set<TaskSectionProvider>()
  private readonly log?: (level: 'info' | 'warn', event: string, detail: string) => void

  constructor(log?: (level: 'info' | 'warn', event: string, detail: string) => void) {
    this.log = log
  }

  get size(): number {
    return this.providers.size
  }

  register(provider: TaskSectionProvider): () => void {
    this.providers.add(provider)
    this.log?.('info', 'task-section-provider-registered', `providers=${this.providers.size}`)
    return () => {
      this.providers.delete(provider)
    }
  }

  collect(
    input: TaskContextInput,
    taken: readonly string[] = [],
    log?: (level: 'warn', event: string, detail: string) => void,
  ): readonly TaskPromptSection[] {
    const seen = new Set(taken)
    const sections: TaskPromptSection[] = []
    for (const provider of this.providers) {
      let produced: readonly TaskPromptSection[] = []
      try {
        produced = provider(input)
      } catch (error) {
        log?.('warn', 'task-section-provider-failed', error instanceof Error ? error.message : String(error))
        continue
      }
      for (const section of produced) {
        if (section.name === '' || section.text === '' || seen.has(section.name)) continue
        seen.add(section.name)
        // The agent contract requires `order` to be a **number** (a missing one fails the
        // whole dispatch). External providers that omit it fall back to the persona tier.
        sections.push({ ...section, order: section.order ?? 120 })
      }
    }
    return sections
  }

  face(): TaskSectionFace {
    return { register: provider => this.register(provider) }
  }
}
