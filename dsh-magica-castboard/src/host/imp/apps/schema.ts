/**
 * Field conventions and validation for assistant apps.
 *
 * `appId` is a UUID v4, generated once at creation and never changed, and it **takes part in
 * paths** (library dir = `partner/<appId>/`).
 *
 * @module dsh-magica-castboard/host/imp/apps/schema
 */
export const APPS_VERSION = 1 as const

export interface ImpAccount {
  /** Platform-side bot account. */
  readonly bot: string
  /** Owner account: the assignee / assigner when creating issues. */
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

/** External view: metadata + absolute library root path. */
export interface ImpAppView extends ImpApp {
  readonly libraryDir: string
}

export interface CreateAppInput {
  readonly name: string
  readonly label?: string
  readonly templateId: string
  /**
   * Owner account. Integration plugins usually do not know the shared-library account and may
   * omit it: it is then left empty, and issue creation falls back to the shared library's own
   * account (`IssueGateway.ownerAccount()`).
   */
  readonly account?: ImpAccount
  readonly persona?: string
  /** Normally not needed: pass the UUID explicitly only when migrating old data. */
  readonly appId?: string
}

export interface InitReport {
  /** Which relative paths were copied from the scaffold. */
  readonly copied: readonly string[]
  /** Whether `persona/person.md` was written. */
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

/** Name: trimmed 1..40 characters, no control characters or path separators. */
export function validName(name: unknown): name is string {
  if (typeof name !== 'string') return false
  const text = name.trim()
  if (text === '' || text.length > NAME_MAX) return false
  if (FORBIDDEN_NAME.test(text)) return false
  return !hasControlChars(text)
}

/** Tag: ≤40 characters, single line (it goes into the session title). */
export function validLabel(label: unknown): label is string {
  if (typeof label !== 'string') return false
  const text = label.trim()
  if (text === '' || text.length > LABEL_MAX) return false
  return !/[\r\n]/.test(text) && !hasControlChars(text)
}

/** Name uniqueness is case-insensitive (on Windows `LiHua` and `lihua` look identical). */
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
