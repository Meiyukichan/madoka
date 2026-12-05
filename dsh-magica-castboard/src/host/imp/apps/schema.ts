/**
 * 助手应用的字段约定与校验。
 *
 * `appId` 是 UUID v4、创建时生成一次、永不变，且**参与路径**（库目录 = `partner/<appId>/`）。
 *
 * @module dsh-magica-castboard/host/imp/apps/schema
 */
export const APPS_VERSION = 1 as const

export interface ImpAccount {
  /** 平台侧机器人账号。 */
  readonly bot: string
  /** 主人账号：建 issue 时的 assignee / assigner。 */
  readonly owner: string
}

export interface ImpApp {
  readonly appId: string
  readonly name: string
  readonly label: string
  readonly plugin: string
  readonly templateId: string
  readonly account: ImpAccount
  readonly createdAt: number
  readonly updatedAt: number
}

/** 对外视图：元数据 + 库根绝对路径。 */
export interface ImpAppView extends ImpApp {
  readonly libraryDir: string
}

export interface CreateAppInput {
  readonly name: string
  readonly label?: string
  readonly templateId: string
  /**
   * 主人账号。接入插件通常不知道共享库账号，可以省略：省略时留空，
   * 建 issue 时用共享库自己的账号兜底（`IssueGateway.ownerAccount()`）。
   */
  readonly account?: ImpAccount
  readonly persona?: string
  /** 一般不用传：迁移旧数据时才显式指定 UUID。 */
  readonly appId?: string
}

export interface InitReport {
  /** 从 scaffold 复制了哪些相对路径。 */
  readonly copied: readonly string[]
  /** 是否写入了 `persona/person.md`。 */
  readonly personaWritten: boolean
}

export type CreateError =
  | 'invalid-name'
  | 'invalid-label'
  | 'name-taken'
  | 'template-not-found'
  | 'staging-failed'

export type CreateAppResult =
  | { ok: true; created: true; app: ImpAppView; report: InitReport }
  | { ok: true; created: false; app: ImpAppView }
  | { ok: false; error: CreateError; detail?: string }

export interface AppsFile {
  readonly version: number
  readonly updatedAt: number
  readonly apps: Readonly<Record<string, ImpApp>>
}

const NAME_MAX = 40
const LABEL_MAX = 40
const FORBIDDEN_NAME = /[/\\:*?"<>|]/

/** 名字：去空白后 1..40 字符，禁控制字符与路径分隔符。 */
export function validName(name: unknown): name is string {
  if (typeof name !== 'string') return false
  const text = name.trim()
  if (text === '' || text.length > NAME_MAX) return false
  if (FORBIDDEN_NAME.test(text)) return false
  return !hasControlChars(text)
}

/** 标签：≤40 字符、单行（它进会话标题）。 */
export function validLabel(label: unknown): label is string {
  if (typeof label !== 'string') return false
  const text = label.trim()
  if (text === '' || text.length > LABEL_MAX) return false
  return !/[\r\n]/.test(text) && !hasControlChars(text)
}

/** 名字唯一性不区分大小写（Windows 上 `LiHua` 与 `lihua` 看起来就是同一个）。 */
export function nameKey(name: string): string {
  return name.trim().toLowerCase()
}

function hasControlChars(text: string): boolean {
  for (const char of text) {
    const code = char.codePointAt(0) ?? 0
    if (code < 32 || code === 127) return true
  }
  return false
}
