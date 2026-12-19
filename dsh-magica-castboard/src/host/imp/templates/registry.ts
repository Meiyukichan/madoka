/**
 * Template registry: one file per id, globally unique, cross-process safe.
 *
 * Concurrency strategy (per docs §3.2):
 * - First write uses `wx`: when two processes first-write at once, only one lands;
 * - Overwrite uses `tmp + fsync + rename`: reads always see a complete file;
 * - `rev` only needs "read → increment → write" inside a lock, so a short `templates.lock` is used.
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
  /** Which assistant uses which template; injected by AppRegistry, used to refuse deletion. */
  private usageOf: (templateId: string) => readonly string[] = () => []

  constructor(options: TemplateRegistryOptions) {
    this.root = options.root
    this.now = options.now ?? (() => Date.now())
    this.log = options.log ?? (() => undefined)
  }

  /** Called by AppRegistry at assembly: gives "which assistants use this template". */
  setUsageResolver(resolver: (templateId: string) => readonly string[]): void {
    this.usageOf = resolver
  }

  /** All templates; broken files are skipped with a warn and do not affect others. */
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

  /** Validation only, no disk write; publish also runs the same set. */
  validate(draft: ImpTemplateDraft): readonly ImpProblem[] {
    return validateDraft(draft)
  }

  /**
   * Publish / update: create with `wx` when absent, otherwise overwrite in place and increment `rev`.
   * When content is unchanged, **do not write and do not touch rev** (idempotent).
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

    // The same id is taken by another plugin: ids are hard-coded, no silent rename
    if (existing.ok) {
      const current = asTemplate(existing.value)
      if (current !== undefined && current.plugin !== normalized.plugin) {
        return { ok: false, error: 'template-id-taken', owner: current.plugin }
      }
      if (current === undefined) {
        // The file exists but is broken: back up, then write as a new template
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
        // Should not happen outside the lock; if it does, fall back to overwrite to ensure "publish succeeds"
        writeJsonAtomic(file, template)
      }
    } else {
      writeJsonAtomic(file, template)
    }

    this.log('info', 'template-published', `${template.templateId} rev=${String(template.rev)} created=${String(current === undefined)}`)
    return { ok: true, template, created: current === undefined, unchanged: false }
  }

  /** Delete; refused when assistants reference it (references come from AppRegistry). */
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
