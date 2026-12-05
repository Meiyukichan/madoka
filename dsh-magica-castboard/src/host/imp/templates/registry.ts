/**
 * 模板注册表：一个 id 一个文件，全局唯一、跨进程安全。
 *
 * 并发策略（照 docs §3.2）：
 * - 首发 `wx`：两个进程同时首发，只有一个能落盘；
 * - 覆盖 `tmp + fsync + rename`：读到的永远是完整文件；
 * - `rev` 只需要"读 → 加一 → 写"在锁内完成，因此用一把短锁 `templates.lock`。
 *
 * @module dsh-magica-castboard/host/imp/templates/registry
 */
import { unlinkSync, readdirSync } from 'node:fs'
import { join } from 'node:path'

import { backupCorrupt, createFileExclusive, readJson, writeJsonAtomic } from '../storage/atomic.ts'
import { withDirLock } from '../storage/lock.ts'
import { templateFile, templatesDir } from '../storage/paths.ts'
import {
  TEMPLATE_VERSION,
  asTemplate,
  normalizeDraft,
  sameContent,
  validateDraft,
  type ImpProblem,
  type ImpTemplate,
  type ImpTemplateDraft,
  type PublishTemplateResult,
} from './schema.ts'

export interface TemplateRegistryOptions {
  readonly root: string
  readonly now?: () => number
  readonly log?: (level: 'info' | 'warn', event: string, detail: string) => void
}

export interface RemoveTemplateResult {
  readonly ok: boolean
  readonly removed?: boolean
  readonly error?: 'template-in-use' | 'template-not-found'
  readonly apps?: readonly string[]
}

export class TemplateRegistry {
  private readonly root: string
  private readonly now: () => number
  private readonly log: (level: 'info' | 'warn', event: string, detail: string) => void
  /** 哪个助手在用哪个模板；由 AppRegistry 注入，删除时用来拒绝。 */
  private usageOf: (templateId: string) => readonly string[] = () => []

  constructor(options: TemplateRegistryOptions) {
    this.root = options.root
    this.now = options.now ?? (() => Date.now())
    this.log = options.log ?? (() => undefined)
  }

  /** AppRegistry 装配时调用：给出"哪些助手在用这个模板"。 */
  setUsageResolver(resolver: (templateId: string) => readonly string[]): void {
    this.usageOf = resolver
  }

  /** 全部模板；坏文件跳过并记 warn，不影响其它模板。 */
  list(): readonly ImpTemplate[] {
    const dir = templatesDir(this.root)
    let names: string[]
    try {
      names = readdirSync(dir)
    } catch {
      return []
    }
    const out: ImpTemplate[] = []
    for (const name of names) {
      if (!name.endsWith('.json')) continue
      const template = this.read(templateFile(this.root, name.slice(0, -'.json'.length)))
      if (template !== undefined) out.push(template)
    }
    return out.sort((a, b) => a.templateId.localeCompare(b.templateId))
  }

  get(templateId: string): ImpTemplate | undefined {
    return this.read(templateFile(this.root, templateId))
  }

  /** 纯校验，不写盘；publish 内部也跑同一套。 */
  validate(draft: ImpTemplateDraft): readonly ImpProblem[] {
    return validateDraft(draft)
  }

  /**
   * 发布 / 更新：不存在则 `wx` 创建，存在则原地覆盖并把 `rev` 加一。
   * 内容没变时**不写盘、不动 rev**（幂等）。
   */
  async publish(draft: ImpTemplateDraft): Promise<PublishTemplateResult> {
    const problems = validateDraft(draft)
    if (problems.length > 0) return { ok: false, error: 'invalid', problems }

    return await withDirLock(join(this.root, '.templates.lock'), () => this.publishLocked(draft))
  }

  private publishLocked(draft: ImpTemplateDraft): PublishTemplateResult {
    const normalized = normalizeDraft(draft)
    const file = templateFile(this.root, normalized.templateId)
    const existing = readJson<unknown>(file)

    // 同 id 被别的插件占用：id 是硬编码的，不自动改名
    if (existing.ok) {
      const current = asTemplate(existing.value)
      if (current !== undefined && current.plugin !== normalized.plugin) {
        return { ok: false, error: 'template-id-taken', owner: current.plugin }
      }
      if (current === undefined) {
        // 文件在但坏了：备份后按新模板写
        const backup = backupCorrupt(file, this.now())
        this.log('warn', 'template-corrupt', `${file}${backup === undefined ? '' : ` → ${backup}`}`)
      } else if (sameContent(normalized, current)) {
        return { ok: true, template: current, created: false, unchanged: true }
      }
    }

    const labelOwner = this.labelOwner(normalized.label, normalized.templateId)
    if (labelOwner !== undefined) return { ok: false, error: 'label-taken', owner: labelOwner }

    const now = this.now()
    const current = existing.ok ? asTemplate(existing.value) : undefined
    const template: ImpTemplate = {
      ...normalized,
      version: TEMPLATE_VERSION,
      rev: current === undefined ? 1 : current.rev + 1,
      createdAt: current?.createdAt ?? now,
      updatedAt: now,
    }

    if (current === undefined) {
      const created = createFileExclusive(file, `${JSON.stringify(template, null, 2)}\n`)
      if (!created) {
        // 锁外不该发生；真发生了就退回覆盖，保证"发布成功"
        writeJsonAtomic(file, template)
      }
    } else {
      writeJsonAtomic(file, template)
    }

    this.log('info', 'template-published', `${template.templateId} rev=${String(template.rev)} created=${String(current === undefined)}`)
    return { ok: true, template, created: current === undefined, unchanged: false }
  }

  /** 删除；有助手引用时拒绝（引用来自 AppRegistry）。 */
  remove(templateId: string): RemoveTemplateResult {
    const file = templateFile(this.root, templateId)
    if (!readJson(file).ok) return { ok: false, error: 'template-not-found' }
    const apps = this.usageOf(templateId)
    if (apps.length > 0) return { ok: false, error: 'template-in-use', apps }
    try {
      unlinkSync(file)
      this.log('info', 'template-removed', templateId)
      return { ok: true, removed: true }
    } catch {
      return { ok: false, error: 'template-not-found' }
    }
  }

  private read(file: string): ImpTemplate | undefined {
    const result = readJson<unknown>(file)
    if (!result.ok) {
      if (result.reason === 'invalid') this.log('warn', 'template-invalid', `${file}: ${result.error}`)
      return undefined
    }
    const template = asTemplate(result.value)
    if (template === undefined) this.log('warn', 'template-invalid', file)
    return template
  }

  private labelOwner(label: string, exceptTemplateId: string): string | undefined {
    for (const template of this.list()) {
      if (template.templateId === exceptTemplateId) continue
      if (template.label === label) return template.plugin
    }
    return undefined
  }
}
