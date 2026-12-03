/**
 * 外部插件给**正式任务会话**补「具名上下文」的注册表。
 *
 * 和 castboard 自己的 `castboard-task-protocol` / `castboard-task-context` 完全同一条路：
 * `buildContexts()` 产出的 `NamedContext[]` 随 `StartSessionOptions.context` 交给 agent，
 * 会话第一轮就有（GUI 里显示为「上下文注入」行），压缩重建时由宿主重新装配。
 *
 * 注册方（例如 `dsh-magica-imp`）通过 `castboard` 服务的 `contexts.register()` 挂自己的 provider；
 * provider 在会话创建那一瞬被同步调用，返回本次会话要追加的条目。
 *
 * @module dsh-magica-castboard/host/exec/task-contexts
 */

/** 一条具名上下文，与 `task-context.ts` 的 `NamedContext` 同形。 */
export interface TaskContextEntry {
  readonly name: string
  readonly text: string
  readonly form?: 'snapshot' | 'instructions' | 'notice'
  readonly summary?: string
}

/** provider 的入参：本次要创建会话的任务与它对应的 issue（有的话）。 */
export interface TaskContextInput {
  readonly task: { readonly id: string; readonly title?: string; readonly workspaceId?: string }
  readonly issueId?: string
}

/** 外部 provider：返回本次会话要追加的上下文条目（可为空）。 */
export type TaskContextProvider = (input: TaskContextInput) => readonly TaskContextEntry[]

/** 供 `castboard` 服务暴露的面。 */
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
   * 汇总本次会话要追加的条目：按注册顺序拼，同名跳过（castboard 自己的条目优先）。
   * provider 抛错只跳过它自己，绝不让建会话失败。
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
 * 同一份内容的第二条腿：**系统提示词 section**。
 *
 * 首轮的具名上下文只活在会话历史里，系统提示词一重建（压缩、格式化重排）就没了；
 * section 属于系统提示词本身，重建后自动回来。castboard 自己的 work-session 就是
 * 「具名上下文 + agent 作用域 section」双腿，这里给正式会话补上同一条腿。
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
        // agent 契约要求 `order` 是**数字**（缺了整条 dispatch 直接失败）。
        // 外部 provider 没给就落到 persona 那一档。
        sections.push({ ...section, order: section.order ?? 120 })
      }
    }
    return sections
  }

  face(): TaskSectionFace {
    return { register: provider => this.register(provider) }
  }
}
