/**
 * Assistant registry: one file for the whole table + short lock + atomic write; creation is a
 * "staging → rename" transaction.
 *
 * Creation order (docs §4.6):
 * ```
 * ① Validate name / tag / template
 * ② Assemble the library in partner/.staging/<appId>-<rand>/ (copy skeleton + write person.md)
 * ③ rename to partner/<appId>/           ← the target directory appears whole, never half a library
 * ④ Write imp-apps.json under the lock; if that fails, delete the directory from ③ (rollback)
 * ```
 *
 * @module dsh-magica-castboard/host/imp/apps/registry
 */
import { existsSync, readFileSync, renameSync, rmSync, statSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'

import { backupCorrupt, ensureDir, readJson, writeFileAtomic, writeJsonAtomic } from '../storage/atomic.ts'
import { withDirLock } from '../storage/lock.ts'
import { appDir, appsFile, partnerRoot, scaffoldDir } from '../storage/paths.ts'
import { copyScaffoldContent } from '../scaffold.ts'
import type { TemplateRegistry } from '../templates/registry.ts'
import {
  APPS_VERSION,
  nameKey,
  validLabel,
  validName,
  type AppsFile,
  type CreateAppInput,
  type CreateAppResult,
  type ImpApp,
  type ImpAppView,
} from './schema.ts'

export interface AppRegistryOptions {
  readonly root: string
  readonly templates: TemplateRegistry
  readonly now?: () => number
  readonly log?: (level: 'info' | 'warn', event: string, detail: string) => void
}

export interface RemoveAppResult {
  readonly ok: boolean
  readonly removed?: boolean
  readonly error?: 'app-not-found'
}

/** Skill library cap (§8.1: `skills.json` ≤15 entries). */
export const MAX_SKILLS = 15

export interface ImpProfileSkill {
  readonly name: string
  readonly description: string
}

/** Assistant "settings": name + persona base + skill library (only the two files that belong to a human). */
export interface ImpAppProfile {
  readonly appId: string
  readonly name: string
  readonly persona: string
  readonly skills: readonly ImpProfileSkill[]
}

export interface UpdateProfilePatch {
  readonly name?: string
  readonly persona?: string
  readonly skills?: readonly ImpProfileSkill[]
}

export type UpdateProfileResult =
  | { ok: true; profile?: ImpAppProfile }
  | { ok: false; error: 'app-not-found' | 'invalid-name' | 'name-taken' | 'skills-too-many' }

/** Read the settings file; missing or empty is treated as absent. */
function readProfileText(file: string): string | undefined {
  try {
    const text = readFileSync(file, 'utf8').trim()
    return text === '' ? undefined : text
  } catch {
    return undefined
  }
}

/** Write the settings file; blank content clears it (delete the file so persona falls back to the template). */
function writeProfileText(file: string, text: string): void {
  const trimmed = text.trim()
  if (trimmed === '') {
    rmSync(file, { force: true })
    return
  }
  ensureDir(join(file, '..'))
  writeFileAtomic(file, `${trimmed}\n`)
}

/** `skills.json` is an array of `{ name, description }`; a broken file is treated as no skills. */
function readProfileSkills(file: string): readonly ImpProfileSkill[] {
  let parsed: unknown
  try {
    parsed = JSON.parse(readFileSync(file, 'utf8'))
  } catch {
    return []
  }
  if (!Array.isArray(parsed)) return []
  const out: ImpProfileSkill[] = []
  for (const item of parsed) {
    if (typeof item !== 'object' || item === null) continue
    const name = (item as Record<string, unknown>)['name']
    if (typeof name !== 'string' || name.trim() === '') continue
    const description = (item as Record<string, unknown>)['description']
    out.push({ name: name.trim(), description: typeof description === 'string' ? description.trim() : '' })
  }
  return out
}

function writeProfileSkills(file: string, skills: readonly ImpProfileSkill[]): void {
  const rows = skills
    .map(skill => ({ name: skill.name.trim(), description: skill.description.trim() }))
    .filter(skill => skill.name !== '')
  ensureDir(join(file, '..'))
  writeJsonAtomic(file, rows)
}

/** Old versions appended the skill library to the end of `person.md` (`skills:\n- name`); extract that part here. */
const LEGACY_SKILLS_BLOCK = /\n*技能库[：:]\s*\n((?:-\s*.+\n?)+)\s*$/

/**
 * Migrate early-version settings files: move the "skill library" section mixed into `person.md` to `skills.json`.
 *
 * Runs once (after migration it no longer matches); broken files are left as-is. Returns whether anything changed.
 */
export function migrateLegacyProfile(dir: string): boolean {
  const personaFile = join(dir, 'persona', 'person.md')
  let text: string
  try {
    text = readFileSync(personaFile, 'utf8')
  } catch {
    return false
  }
  const match = LEGACY_SKILLS_BLOCK.exec(text)
  if (match === null) return false

  const names = (match[1] ?? '')
    .split('\n')
    .map(line => line.replace(/^-\s*/, '').trim())
    .filter(name => name !== '')

  const skillsFile = join(dir, 'skills.json')
  const existing = readProfileSkills(skillsFile)
  const known = new Set(existing.map(skill => skill.name))
  const merged = [...existing]
  for (const name of names) {
    if (known.has(name) || merged.length >= MAX_SKILLS) continue
    known.add(name)
    // Old data has only the name: leave the description empty; rendering then shows only the name (see the skills block in persona-context).
    merged.push({ name, description: '' })
  }

  writeProfileText(personaFile, text.slice(0, match.index))
  writeProfileSkills(skillsFile, merged)
  return true
}

export class AppRegistry {
  private readonly root: string
  private readonly templates: TemplateRegistry
  private readonly now: () => number
  private readonly log: (level: 'info' | 'warn', event: string, detail: string) => void
  private apps = new Map<string, ImpApp>()
  private loaded = false
  /** File mtime at the last read (0 = file does not exist). */
  private loadedMtime = 0
  private readonly listeners = new Set<() => void>()

  /** Notifies when the assistant table changes (create / rename / template delete / settings update / owner binding). */
  onChange(listener: () => void): () => void {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  private changed(): void {
    for (const listener of this.listeners) {
      try {
        listener()
      } catch {
        // A failing listener does not affect the write
      }
    }
  }

  constructor(options: AppRegistryOptions) {
    this.root = options.root
    this.templates = options.templates
    this.now = options.now ?? (() => Date.now())
    this.log = options.log ?? (() => undefined)
    this.templates.setUsageResolver(templateId =>
      [...this.apps.values()].filter(app => app.templateId === templateId).map(app => app.appId),
    )
  }

  /** First disk read (empty table after backing up a broken file). Later reads use memory. */
  ready(): void {
    if (this.loaded) return
    this.loaded = true
    this.apps = this.load()
    this.loadedMtime = mtimeOf(appsFile(this.root))
    this.afterLoad()
  }

  /**
   * An external (IM integration plugin) may write `imp-apps.json` after this host's `ready()`:
   * plugin `apply` order is not guaranteed, and an implementation that locks in after one read
   * would be stuck on `app-not-found`. Re-read once by mtime here.
   *
   * **Keep memory** when the file is written empty / broken: a bad write must not wipe a
   * running assistant.
   */
  refreshIfChanged(): void {
    this.ready()
    const mtime = mtimeOf(appsFile(this.root))
    if (mtime === this.loadedMtime) return
    const next = this.load()
    this.loadedMtime = mtime
    if (next.size === 0 && this.apps.size > 0) {
      this.log('warn', 'apps-reload-empty', '文件为空或不可读，保留内存中的助手表')
      return
    }
    this.apps = next
    this.afterLoad()
    for (const listener of this.listeners) {
      try {
        listener()
      } catch {
        // One failing listener must not affect other listeners
      }
    }
  }

  /** Post-read finishing: fill in missing skeleton files and migrate early formats. */
  private afterLoad(): void {
    // Early versions appended the skill library to the end of `person.md`: migrate once at startup; not matching afterwards is idempotent.
    for (const app of this.apps.values()) {
      try {
        // External migration (IM integration plugin) may have written only persona; skeleton files can be missing: fill gaps only, never overwrite.
        // Fill gaps only, never overwrite: external migration may have written the content already.
        copyScaffoldContent(scaffoldDir(this.root), appDir(this.root, app.appId))
        if (migrateLegacyProfile(appDir(this.root, app.appId))) {
          this.log('info', 'profile-migrated', `${app.appId}: 技能库从 person.md 搬到 skills.json`)
        }
      } catch (error) {
        this.log('warn', 'profile-migrate-failed', `${app.appId}: ${error instanceof Error ? error.message : String(error)}`)
      }
    }
  }

  list(): readonly ImpAppView[] {
    this.ready()
    return [...this.apps.values()]
      .map(app => this.viewOf(app))
      .sort((a, b) => a.name.localeCompare(b.name))
  }

  get(appId: string): ImpAppView | undefined {
    this.ready()
    const app = this.apps.get(appId)
    return app === undefined ? undefined : this.viewOf(app)
  }

  byName(name: string): ImpAppView | undefined {
    this.ready()
    const key = nameKey(name)
    for (const app of this.apps.values()) if (nameKey(app.name) === key) return this.viewOf(app)
    return undefined
  }

  async create(input: CreateAppInput): Promise<CreateAppResult> {
    this.ready()
    const name = typeof input.name === 'string' ? input.name.trim() : ''
    if (!validName(name)) return { ok: false, error: 'invalid-name' }

    const template = this.templates.get(input.templateId)
    if (template === undefined) return { ok: false, error: 'template-not-found' }

    const label = input.label === undefined ? template.name.zh : input.label.trim()
    if (!validLabel(label)) return { ok: false, error: 'invalid-label' }

    const existing = this.byName(name)
    if (existing !== undefined) return { ok: true, created: false, app: existing }

    const appId = input.appId ?? randomUUID()
    const now = this.now()
    const app: ImpApp = {
      appId,
      name,
      label,
      plugin: template.plugin,
      templateId: input.templateId,
      account: input.account ?? { bot: '', owner: '' },
      createdAt: now,
      updatedAt: now,
    }

    const target = appDir(this.root, appId)
    // An existing target directory has two sources: ① external migration (IM integration plugin) already populated the library; ② a retry for the same appId.
    // Neither case **may overwrite**: fill gaps only (skeleton + missing person.md), and do not record it as "created in this run",
    // or a later ledger write failure would delete someone else's library.
    let createdDir = false
    let copied: readonly string[] = []
    if (existsSync(target)) {
      try {
        copied = copyScaffoldContent(scaffoldDir(this.root), target)
        const person = join(target, 'persona', 'person.md')
        if (!existsSync(person)) {
          ensureDir(join(target, 'persona'))
          // An empty file rather than a default persona: persona belongs to the user; the host does not decide for them.
          writeFileAtomic(person, '')
        }
      } catch (error) {
        return { ok: false, error: 'staging-failed', detail: errorText(error) }
      }
    } else {
      const staged = join(partnerRoot(this.root), '.staging', `${appId}-${randomUUID()}`)
      // Clean up the temp dir in both cases: on success staged was renamed away, on failure delete staged first; no `.staging` is left.
      const clearStaging = (): void => {
        rmSync(staged, { recursive: true, force: true })
        rmSync(join(partnerRoot(this.root), '.staging'), { recursive: true, force: true })
      }
      try {
        ensureDir(staged)
        copied = copyScaffoldContent(scaffoldDir(this.root), staged)
      } catch (error) {
        clearStaging()
        return { ok: false, error: 'staging-failed', detail: errorText(error) }
      }

      const persona = input.persona ?? template.persona
      if (persona !== undefined && persona.trim() !== '') {
        ensureDir(join(staged, 'persona'))
        writeFileAtomic(join(staged, 'persona', 'person.md'), `${persona.trim()}\n`)
      }

      try {
        renameSync(staged, target)
        clearStaging()
        createdDir = true
      } catch (error) {
        clearStaging()
        return { ok: false, error: 'staging-failed', detail: errorText(error) }
      }
    }

    // persona: do not overwrite when the directory exists (the user's library belongs to the user); for a new one, write from the input / template.
    const persona = input.persona ?? template.persona
    let personaWritten = false
    if (!createdDir) {
      personaWritten = false
    } else if (persona !== undefined && persona.trim() !== '') {
      ensureDir(join(target, 'persona'))
      writeFileAtomic(join(target, 'persona', 'person.md'), `${persona.trim()}\n`)
      personaWritten = true
    }

    try {
      await withDirLock(join(this.root, '.imp-apps.lock'), () => {
        const fresh = this.load()
        if ([...fresh.values()].some(item => nameKey(item.name) === nameKey(name))) {
          throw new NameTakenError()
        }
        fresh.set(appId, app)
        this.saveLocked(fresh)
        this.apps = fresh
        this.loaded = true
      })
    } catch (error) {
      if (createdDir) rmSync(appDir(this.root, appId), { recursive: true, force: true })
      if (error instanceof NameTakenError) {
        const winner = this.byName(name)
        if (winner !== undefined) return { ok: true, created: false, app: winner }
        return { ok: false, error: 'name-taken' }
      }
      return { ok: false, error: 'staging-failed', detail: errorText(error) }
    }

    this.log('info', 'app-created', `${appId} ${name}`)
    return { ok: true, created: true, app: this.viewOf(app), report: { copied, personaWritten } }
  }

  async rename(appId: string, name: string): Promise<CreateAppResult | { ok: false; error: 'app-not-found' }> {
    this.ready()
    const app = this.apps.get(appId)
    if (app === undefined) return { ok: false, error: 'app-not-found' }
    const trimmed = name.trim()
    if (!validName(trimmed)) return { ok: false, error: 'invalid-name' }
    const holder = this.byName(trimmed)
    if (holder !== undefined && holder.appId !== appId) return { ok: false, error: 'name-taken' }

    const updated: ImpApp = { ...app, name: trimmed, updatedAt: this.now() }
    await withDirLock(join(this.root, '.imp-apps.lock'), () => {
      const fresh = this.load()
      fresh.set(appId, updated)
      this.saveLocked(fresh)
      this.apps = fresh
    })
    this.log('info', 'app-renamed', `${appId} → ${trimmed}`)
    return { ok: true, created: false, app: this.viewOf(updated) }
  }

  /**
   * Read the assistant's "settings": name (ledger) + persona base (`persona/person.md`) + skill library (`skills.json`).
   * Integration plugin settings pages read only this and do not keep their own copy.
   */
  readProfile(appId: string): ImpAppProfile | undefined {
    this.ready()
    const app = this.apps.get(appId)
    if (app === undefined) return undefined
    const dir = appDir(this.root, appId)
    return {
      appId,
      name: app.name,
      persona: readProfileText(join(dir, 'persona', 'person.md')) ?? '',
      skills: readProfileSkills(join(dir, 'skills.json')),
    }
  }

  /**
   * Change the assistant's "settings": name / persona base / skill library.
   *
   * Only the two files that belong to a human (§8.1 three-library boundary) are written:
   * `persona/person.md` and `skills.json`; distillation output (character / discipline / memory)
   * is never touched.
   */
  async updateProfile(appId: string, patch: UpdateProfilePatch): Promise<UpdateProfileResult> {
    this.ready()
    const app = this.apps.get(appId)
    if (app === undefined) return { ok: false, error: 'app-not-found' }
    if (patch.skills !== undefined && patch.skills.length > MAX_SKILLS) {
      return { ok: false, error: 'skills-too-many' }
    }

    if (patch.name !== undefined && patch.name.trim() !== app.name) {
      const renamed = await this.rename(appId, patch.name)
      if (!renamed.ok) {
        return { ok: false, error: renamed.error === 'name-taken' ? 'name-taken' : renamed.error === 'invalid-name' ? 'invalid-name' : 'app-not-found' }
      }
    }
    const dir = appDir(this.root, appId)
    if (patch.persona !== undefined) writeProfileText(join(dir, 'persona', 'person.md'), patch.persona)
    if (patch.skills !== undefined) writeProfileSkills(join(dir, 'skills.json'), patch.skills)
    this.log('info', 'app-profile-updated', `${appId}: ${[
      patch.name === undefined ? '' : 'name',
      patch.persona === undefined ? '' : 'persona',
      patch.skills === undefined ? '' : 'skills',
    ].filter(Boolean).join(',')}`)
    return { ok: true, profile: this.readProfile(appId) }
  }

  /**
   * Bind the owner (one owner per assistant; once a real person is bound it stays).
   *
   * The shared-library account (e.g. demo-account) is the bridge's identity, not the owner,
   * so an adapter that knows the real person may replace it once.
   *
   * One more replacement is allowed: an owner recorded with a per-app `open_id`
   * (`ou_…`) is replaced by a `union_id` (`on_…`). `open_id` cannot be compared
   * across bots or chat types, so such a record could never match a group message.
   * This only upgrades the key of the same person; it never swaps one person for another.
   *
   * @param appId - Assistant.
   * @param owner - Owner identity, `display name (union_id)` for IM adapters.
   * @param options - `overwrite`: allow replacing an owner that is still the bare account.
   */
  async setOwner(appId: string, owner: string, options: { readonly overwrite?: boolean } = {}): Promise<void> {
    const current = this.apps.get(appId)
    if (current === undefined) return
    const trimmed = owner.trim()
    if (trimmed === '') return
    const existing = current.account.owner
    if (existing === trimmed) return
    const stillBareAccount = existing !== '' && !existing.includes('(')
    const staleOpenId = idInOwner(existing)?.startsWith('ou_') === true && idInOwner(trimmed)?.startsWith('on_') === true
    const mayReplace = existing === '' || stillBareAccount || staleOpenId
    // A bound real owner is final: never flip it back and forth between sessions.
    if (!mayReplace && options.overwrite !== true) return
    if (!mayReplace) return
    const updated: ImpApp = { ...current, account: { ...current.account, owner: trimmed }, updatedAt: this.now() }
    await withDirLock(join(this.root, '.imp-apps.lock'), () => {
      const fresh = this.load()
      fresh.set(appId, updated)
      this.saveLocked(fresh)
      this.apps = fresh
    })
    this.log('info', 'app-owner-bound', `${appId} → ${trimmed}${staleOpenId ? ' (upgraded from open_id)' : ''}`)
  }


  /**
   * Bind the bot identity (§6.3.1 `<assistant bot="…" />`): the integration plugin writes the platform-side bot id here.
   * Do not overwrite if already bound (swapping bots means swapping assistants and should not happen silently).
   */
  async setBot(appId: string, bot: string): Promise<void> {
    this.ready()
    const current = this.apps.get(appId)
    if (current === undefined) return
    const trimmed = bot.trim()
    if (trimmed === '' || current.account.bot === trimmed) return
    const updated: ImpApp = { ...current, account: { ...current.account, bot: trimmed }, updatedAt: this.now() }
    await withDirLock(join(this.root, '.imp-apps.lock'), () => {
      const fresh = this.load()
      fresh.set(appId, updated)
      this.saveLocked(fresh)
      this.apps = fresh
    })
    this.log('info', 'app-bot-bound', `${appId} → ${trimmed}`)
  }

  /** Change template: only templateId changes, the library stays; library upgrades go through reinitialize. */
  async retemplate(appId: string, templateId: string): Promise<ImpAppView | undefined> {
    this.ready()
    const app = this.apps.get(appId)
    if (app === undefined || this.templates.get(templateId) === undefined) return undefined
    const updated: ImpApp = { ...app, templateId, updatedAt: this.now() }
    await withDirLock(join(this.root, '.imp-apps.lock'), () => {
      const fresh = this.load()
      fresh.set(appId, updated)
      this.saveLocked(fresh)
      this.apps = fresh
    })
    return this.viewOf(updated)
  }

  /** Explicit reinstall: fill in missing skeleton files only, never overwrite existing content; also migrate early-version settings files. */
  reinitialize(appId: string): readonly string[] {
    this.ready()
    if (!this.apps.has(appId)) return []
    const dir = appDir(this.root, appId)
    if (migrateLegacyProfile(dir)) this.log('info', 'profile-migrated', `${appId}: 技能库从 person.md 搬到 skills.json`)
    const copied = copyScaffoldContent(scaffoldDir(this.root), dir)
    if (copied.length > 0) this.log('info', 'library-scaffolded', `${appId}: ${copied.join(', ')}`)
    return copied
  }

  /** Delete an assistant: record + library directory (`keepLibrary` deletes only the record). */
  async remove(appId: string, options: { keepLibrary?: boolean } = {}): Promise<RemoveAppResult> {
    this.ready()
    if (!this.apps.has(appId)) return { ok: false, error: 'app-not-found' }

    await withDirLock(join(this.root, '.imp-apps.lock'), () => {
      const fresh = this.load()
      fresh.delete(appId)
      this.saveLocked(fresh)
      this.apps = fresh
    })

    if (options.keepLibrary !== true) {
      rmSync(appDir(this.root, appId), { recursive: true, force: true })
    }
    this.log('info', 'app-removed', `${appId} keepLibrary=${String(options.keepLibrary === true)}`)
    return { ok: true, removed: true }
  }

  private viewOf(app: ImpApp): ImpAppView {
    return { ...app, libraryDir: appDir(this.root, app.appId) }
  }

  private load(): Map<string, ImpApp> {
    const file = appsFile(this.root)
    const result = readJson<AppsFile>(file)
    if (!result.ok) {
      if (result.reason === 'invalid') {
        const backup = backupCorrupt(file, this.now())
        this.log('warn', 'apps-corrupt', `${file}${backup === undefined ? '' : ` → ${backup}`}`)
      }
      return new Map()
    }
    const map = new Map<string, ImpApp>()
    for (const raw of Object.values(result.value.apps ?? {})) {
      if (typeof raw?.appId !== 'string' || !validName(raw.name)) {
        this.log('warn', 'app-invalid', String(raw?.appId ?? '?'))
        continue
      }
      // Old records may lack account (early integration plugins did not pass it): default it so downstream dereferences do not crash.
      const app = raw as ImpApp
      map.set(app.appId, app.account === undefined ? { ...app, account: { bot: '', owner: '' } } : app)
    }
    return map
  }

  private saveLocked(apps: Map<string, ImpApp>): void {
    const file: AppsFile = {
      version: APPS_VERSION,
      updatedAt: this.now(),
      apps: Object.fromEntries(apps),
    }
    writeJsonAtomic(appsFile(this.root), file)
    // Same as above: our own writes should not trigger the next reload.
    this.loadedMtime = mtimeOf(appsFile(this.root))
    // All write paths go through here: create / rename / change template / bind owner / delete.
    this.changed()
  }
}

class NameTakenError extends Error {
  constructor() {
    super('name-taken')
    this.name = 'NameTakenError'
  }
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** The id inside the trailing parentheses of an owner value, if any. */
function idInOwner(owner: string): string | undefined {
  return owner.match(/\(([^()]+)\)\s*$/)?.[1]?.trim()
}

/** Whether a directory exists (for diagnostics/tests). */
export function appDirExists(root: string, appId: string): boolean {
  return existsSync(appDir(root, appId))
}

/** File mtime (ms); returns 0 when missing or unreadable. */
function mtimeOf(file: string): number {
  try {
    return statSync(file).mtimeMs
  } catch {
    return 0
  }
}