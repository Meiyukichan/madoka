/**
 * Assistant template field conventions and validation: the same set runs on both publish and read.
 *
 * Unknown keys are rejected strictly so that "adding a field" must come with a `version` bump —
 * otherwise an old version would silently drop new fields and write them back, and two processes
 * would disagree on the same template.
 *
 * @module dsh-magica-castboard/host/imp/templates/schema
 */
export const TEMPLATE_VERSION = 1 as const

/** Draft supplied by a plugin at publish: excludes imp-maintained version / rev / timestamps. */
export interface ImpTemplateDraft {
  readonly templateId: string
  readonly label: string
  readonly name: { readonly zh: string; readonly en?: string }
  readonly description: string
  readonly plugin: string
  readonly persona?: string
  readonly package?: { readonly fileId: string; readonly sha256?: string; readonly bytes?: number }
  readonly channels?: Readonly<Record<string, { readonly templates: Readonly<Record<string, string>> }>>
}

/** On-disk form: draft + format version + revision + timestamps. */
export interface ImpTemplate extends ImpTemplateDraft {
  readonly version: number
  readonly rev: number
  readonly createdAt: number
  readonly updatedAt: number
}

export interface ImpProblem {
  readonly field: string
  readonly code: string
}

export type PublishTemplateResult =
  | { ok: true; template: ImpTemplate; created: boolean; unchanged: boolean }
  | { ok: false; error: 'template-id-taken'; owner: string }
  | { ok: false; error: 'label-taken'; owner: string }
  | { ok: false; error: 'invalid'; problems: readonly ImpProblem[] }

const TEMPLATE_ID = /^[a-z0-9][a-z0-9-]{0,47}$/
const LABEL = /^[a-z][a-z0-9_]{1,23}$/
const FILE_ID = /^[A-Za-z0-9_-]{1,128}$/
const SHA256 = /^[0-9a-f]{64}$/
const CHANNEL_ID = /^[a-z0-9-]{1,32}$/
const PLUGIN_NAME = /^(@[a-z0-9-~][a-z0-9-._~]*\/)?[a-z0-9-~][a-z0-9-._~]*$/
const MAX_PERSONA = 2048
const MAX_DESCRIPTION = 500
const MAX_NAME = 40
const MAX_PACKAGE_BYTES = 512 * 1024 * 1024
const MAX_CHANNEL_FILES = 16
const MAX_CHANNEL_FILE_BYTES = 32 * 1024
const MAX_CHANNEL_TOTAL_BYTES = 512 * 1024

const KNOWN_KEYS = new Set([
  'templateId',
  'label',
  'name',
  'description',
  'plugin',
  'persona',
  'package',
  'channels',
])

const KNOWN_PACKAGE_KEYS = new Set(['fileId', 'sha256', 'bytes'])

/** Validate a draft; an empty array means it passed. */
export function validateDraft(draft: unknown): readonly ImpProblem[] {
  const problems: ImpProblem[] = []
  if (typeof draft !== 'object' || draft === null) return [{ field: '', code: 'not-an-object' }]
  const value = draft as Record<string, unknown>

  for (const key of Object.keys(value)) {
    if (!KNOWN_KEYS.has(key)) problems.push({ field: key, code: 'unknown-field' })
  }

  requireString(problems, value, 'templateId', TEMPLATE_ID, 'invalid-template-id')
  requireString(problems, value, 'label', LABEL, 'invalid-label')
  requireString(problems, value, 'plugin', PLUGIN_NAME, 'invalid-plugin')
  requireDescription(problems, value)
  requireName(problems, value)
  requirePersona(problems, value)
  requirePackage(problems, value)
  requireChannels(problems, value)

  return problems
}

/** Normalize before writing: keep only known keys so the file written back is not polluted by extras. */
export function normalizeDraft(draft: ImpTemplateDraft): ImpTemplateDraft {
  return {
    templateId: draft.templateId,
    label: draft.label,
    name: draft.name,
    description: draft.description,
    plugin: draft.plugin,
    ...(draft.persona === undefined ? {} : { persona: draft.persona }),
    ...(draft.package === undefined ? {} : { package: draft.package }),
    ...(draft.channels === undefined ? {} : { channels: draft.channels }),
  }
}

/** Whether content matches the existing template (ignoring imp-maintained fields). */
export function sameContent(a: ImpTemplateDraft, b: ImpTemplate): boolean {
  return JSON.stringify(normalizeDraft(a)) === JSON.stringify(normalizeDraft(b))
}

/** Recognize a template from arbitrary JSON read from disk; returns undefined when unrecognized. */
export function asTemplate(value: unknown): ImpTemplate | undefined {
  if (typeof value !== 'object' || value === null) return undefined
  const raw = value as Record<string, unknown>
  if (raw['version'] !== TEMPLATE_VERSION) return undefined
  if (typeof raw['rev'] !== 'number' || raw['rev'] < 1) return undefined
  if (typeof raw['createdAt'] !== 'number' || typeof raw['updatedAt'] !== 'number') return undefined
  const stripped: Record<string, unknown> = {}
  for (const key of KNOWN_KEYS) if (raw[key] !== undefined) stripped[key] = raw[key]
  if (validateDraft(stripped).length > 0) return undefined
  return raw as unknown as ImpTemplate
}

function requireString(
  problems: ImpProblem[],
  value: Record<string, unknown>,
  field: string,
  pattern: RegExp,
  code: string,
): void {
  const raw = value[field]
  if (typeof raw !== 'string' || !pattern.test(raw)) problems.push({ field, code })
}

function requireName(problems: ImpProblem[], value: Record<string, unknown>): void {
  const name = value['name']
  if (typeof name !== 'object' || name === null) {
    problems.push({ field: 'name', code: 'invalid-name' })
    return
  }
  const zh = (name as Record<string, unknown>)['zh']
  const en = (name as Record<string, unknown>)['en']
  if (!singleLine(zh, MAX_NAME)) problems.push({ field: 'name.zh', code: 'invalid-name' })
  if (en !== undefined && !singleLine(en, MAX_NAME)) problems.push({ field: 'name.en', code: 'invalid-name' })
}

function requireDescription(problems: ImpProblem[], value: Record<string, unknown>): void {
  if (!singleLine(value['description'], MAX_DESCRIPTION)) {
    problems.push({ field: 'description', code: 'invalid-description' })
  }
}

function requirePersona(problems: ImpProblem[], value: Record<string, unknown>): void {
  const persona = value['persona']
  if (persona === undefined) return
  if (typeof persona !== 'string' || persona.length > MAX_PERSONA || hasControlChars(persona, true)) {
    problems.push({ field: 'persona', code: 'invalid-persona' })
  }
}

function requirePackage(problems: ImpProblem[], value: Record<string, unknown>): void {
  const pkg = value['package']
  if (pkg === undefined) return
  if (typeof pkg !== 'object' || pkg === null) {
    problems.push({ field: 'package', code: 'invalid-package' })
    return
  }
  const raw = pkg as Record<string, unknown>
  for (const key of Object.keys(raw)) {
    if (!KNOWN_PACKAGE_KEYS.has(key)) problems.push({ field: `package.${key}`, code: 'invalid-package' })
  }
  const fileId = raw['fileId']
  if (typeof fileId !== 'string' || !FILE_ID.test(fileId)) problems.push({ field: 'package.fileId', code: 'invalid-file-id' })
  const sha256 = raw['sha256']
  if (sha256 !== undefined && (typeof sha256 !== 'string' || !SHA256.test(sha256))) {
    problems.push({ field: 'package.sha256', code: 'invalid-package-hash' })
  }
  const bytes = raw['bytes']
  if (bytes !== undefined && (typeof bytes !== 'number' || !Number.isInteger(bytes) || bytes <= 0 || bytes > MAX_PACKAGE_BYTES)) {
    problems.push({ field: 'package.bytes', code: 'invalid-package-size' })
  }
}

function requireChannels(problems: ImpProblem[], value: Record<string, unknown>): void {
  const channels = value['channels']
  if (channels === undefined) return
  if (typeof channels !== 'object' || channels === null || Array.isArray(channels)) {
    problems.push({ field: 'channels', code: 'invalid-channels' })
    return
  }
  for (const [id, channel] of Object.entries(channels as Record<string, unknown>)) {
    const field = `channels.${id}`
    if (!CHANNEL_ID.test(id)) {
      problems.push({ field, code: 'invalid-channels' })
      continue
    }
    if (typeof channel !== 'object' || channel === null) {
      problems.push({ field, code: 'invalid-channels' })
      continue
    }
    const raw = channel as Record<string, unknown>
    for (const key of Object.keys(raw)) {
      if (key !== 'templates') problems.push({ field: `${field}.${key}`, code: 'invalid-channels' })
    }
    const templates = raw['templates']
    if (typeof templates !== 'object' || templates === null || Array.isArray(templates)) {
      problems.push({ field: `${field}.templates`, code: 'invalid-channel-templates' })
      continue
    }
    const entries = Object.entries(templates as Record<string, unknown>)
    if (entries.length > MAX_CHANNEL_FILES) {
      problems.push({ field: `${field}.templates`, code: 'invalid-channel-templates' })
    }
    let total = 0
    for (const [path, content] of entries) {
      if (!safeRelativePath(path) || typeof content !== 'string') {
        problems.push({ field: `${field}.templates`, code: 'invalid-channel-templates' })
        continue
      }
      const bytes = Buffer.byteLength(content, 'utf8')
      total += bytes
      if (bytes > MAX_CHANNEL_FILE_BYTES) problems.push({ field: `${field}.templates.${path}`, code: 'invalid-channel-templates' })
    }
    if (total > MAX_CHANNEL_TOTAL_BYTES) problems.push({ field: `${field}.templates`, code: 'invalid-channel-templates' })
  }
}

function singleLine(value: unknown, max: number): boolean {
  if (typeof value !== 'string') return false
  const text = value.trim()
  if (text === '' || text.length > max) return false
  return !/[\r\n]/.test(text) && !hasControlChars(text, false)
}

function hasControlChars(text: string, allowNewlines: boolean): boolean {
  for (const char of text) {
    const code = char.codePointAt(0) ?? 0
    if (code === 9) continue
    if (allowNewlines && (code === 10 || code === 13)) continue
    if (code < 32 || code === 127) return true
  }
  return false
}

function safeRelativePath(path: string): boolean {
  if (path === '' || path.startsWith('/') || path.includes('\\') || path.includes('..')) return false
  return /^[A-Za-z0-9._/-]+$/.test(path)
}
