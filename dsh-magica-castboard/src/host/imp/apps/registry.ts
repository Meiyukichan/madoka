/**
 * 助手注册表：整表一个文件 + 短锁 + 原子写；创建走"staging → rename"事务。
 *
 * 创建顺序（docs §4.6）：
 * ```
 * ① 校验名字 / 标签 / 模板
 * ② 在 partner/.staging/<appId>-<rand>/ 里组装库（复制骨架 + 写 person.md）
 * ③ rename 到 partner/<appId>/           ← 目标目录一次成形，不留半套库
 * ④ 锁内写 imp-apps.json；写失败就删掉 ③ 的目录（回滚）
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

/** 技能库上限（§8.1：`skills.json` ≤15 条）。 */
export const MAX_SKILLS = 15

export interface ImpProfileSkill {
  readonly name: string
  readonly description: string
}

/** 助手的「设定」：名字 + 人格底座 + 技能库（只含属于人的那两份文件）。 */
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

/** 读设定文件；不存在或为空当没有。 */
function readProfileText(file: string): string | undefined {
  try {
    const text = readFileSync(file, 'utf8').trim()
    return text === '' ? undefined : text
  } catch {
    return undefined
  }
}

/** 写设定文件；空白内容等于清空（删掉文件，让 persona 回落模板）。 */
function writeProfileText(file: string, text: string): void {
  const trimmed = text.trim()
  if (trimmed === '') {
    rmSync(file, { force: true })
    return
  }
  ensureDir(join(file, '..'))
  writeFileAtomic(file, `${trimmed}\n`)
}

/** `skills.json` 是 `{ name, description }` 数组；坏文件当作没有技能。 */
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

/** 老版本把技能库写进 `person.md` 的尾巴（`技能库：\n- name`），这里把那段摘出来。 */
const LEGACY_SKILLS_BLOCK = /\n*技能库[：:]\s*\n((?:-\s*.+\n?)+)\s*$/

/**
 * 迁移早期版本的设定文件：`person.md` 里混进的「技能库」段落搬到 `skills.json`。
 *
 * 只做一次（迁移后就匹配不到了），坏文件保持原样。返回是否改动过。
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
    // 老数据只有名字：描述留空，渲染时只出名字（见 persona-context 的 skills 段）。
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
  /** 上次读盘时文件的 mtime（0 = 文件不存在）。 */
  private loadedMtime = 0
  private readonly listeners = new Set<() => void>()

  /** 助手表变化（新建 / 改名 / 删模板 / 设定更新 / 主人账号绑定）时通知。 */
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
        // 监听器失败不影响写入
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

  /** 首次读盘（坏文件备份后空表）。之后的读走内存。 */
  ready(): void {
    if (this.loaded) return
    this.loaded = true
    this.apps = this.load()
    this.loadedMtime = mtimeOf(appsFile(this.root))
    this.afterLoad()
  }

  /**
   * 外部（IM 接入插件）可能在本宿主 `ready()` 之后才写 `imp-apps.json`：插件 `apply` 的顺序
   * 不保证，读一次就锁死的实现会一直 `app-not-found`。这里按 mtime 补读一次。
   *
   * 文件被写成空 / 坏的时候**保留内存**：不能因为一次坏写把正在跑的助手抹掉。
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
        // 一个监听器出错不能影响其他监听器
      }
    }
  }

  /** 读盘之后的收尾：补齐骨架、迁移早期格式。 */
  private afterLoad(): void {
    // 早期版本把技能库拼在 `person.md` 尾巴：启动时迁移一次，之后再匹配不到就是幂等的。
    for (const app of this.apps.values()) {
      try {
        // 外部迁移（IM 接入插件）只写了 persona，骨架文件可能缺：只补缺、不覆盖。
        // 只补缺、不覆盖：外部迁移可能已经写好内容。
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
    // 目标目录已存在有两种来源：① 外部迁移（IM 接入插件）已经落好库；② 重试同一个 appId。
    // 两种情况都**不能覆盖**：只补缺（骨架 + 缺失的 person.md），也不把它记成「本次新建」，
    // 否则后面写账本失败时会把别人的库删掉。
    let createdDir = false
    let copied: readonly string[] = []
    if (existsSync(target)) {
      try {
        copied = copyScaffoldContent(scaffoldDir(this.root), target)
        const person = join(target, 'persona', 'person.md')
        if (!existsSync(person)) {
          ensureDir(join(target, 'persona'))
          // 空文件而不是塞一段默认人格：人格归用户，宿主不替他决定。
          writeFileAtomic(person, '')
        }
      } catch (error) {
        return { ok: false, error: 'staging-failed', detail: errorText(error) }
      }
    } else {
      const staged = join(partnerRoot(this.root), '.staging', `${appId}-${randomUUID()}`)
      // 临时目录用完即清：成功时 staged 已被改名移走，失败时先删 staged；两种情况都不留 `.staging`。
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

    // 人格：目录已存在时不覆盖（用户的库归用户）；新建时按入参 / 模板写。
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
   * 读助手的「设定」：名字（账本）+ 人格底座（`persona/person.md`）+ 技能库（`skills.json`）。
   * 接入插件的设置页只读这里，不自己存一份。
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
   * 改助手的「设定」：名字 / 人格底座 / 技能库。
   *
   * 只写属于「人」的那两份文件（§8.1 三库边界）：`persona/person.md` 与 `skills.json`；
   * 蒸馏产物（character / discipline / memory）一概不碰。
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
   * The shared-library account (e.g. yukino) is the bridge's identity, not the owner,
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
   * 绑定机器人身份（§6.3.1 `<assistant bot="…" />`）：接入插件把平台侧的机器人 id 写进来。
   * 已经绑过就不覆盖（换机器人属于换助手，不该悄悄发生）。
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

  /** 换模板：只改 templateId，不动库；库的升级走 reinitialize。 */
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

  /** 显式重装：只补缺失的骨架文件，绝不覆盖已有内容；顺手迁移早期版本的设定文件。 */
  reinitialize(appId: string): readonly string[] {
    this.ready()
    if (!this.apps.has(appId)) return []
    const dir = appDir(this.root, appId)
    if (migrateLegacyProfile(dir)) this.log('info', 'profile-migrated', `${appId}: 技能库从 person.md 搬到 skills.json`)
    const copied = copyScaffoldContent(scaffoldDir(this.root), dir)
    if (copied.length > 0) this.log('info', 'library-scaffolded', `${appId}: ${copied.join(', ')}`)
    return copied
  }

  /** 删除助手：记录 + 库目录（`keepLibrary` 只删记录）。 */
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
      // 老记录可能没有 account（早期接入插件没传）：补默认值，避免下游解引用崩溃。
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
    // 同上：自己的写入不该触发下一次重载。
    this.loadedMtime = mtimeOf(appsFile(this.root))
    // 所有写入路径都经过这里：建助手 / 改名 / 换模板 / 绑主人 / 删除。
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

/** 目录是否存在（给排障/测试用）。 */
export function appDirExists(root: string, appId: string): boolean {
  return existsSync(appDir(root, appId))
}

/** 文件 mtime（毫秒）；不存在或不可读返回 0。 */
function mtimeOf(file: string): number {
  try {
    return statSync(file).mtimeMs
  } catch {
    return 0
  }
}