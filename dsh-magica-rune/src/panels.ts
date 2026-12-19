/**
 * "Official UI plugin" switches: read/write the **profile**'s `cordis.patch.yml`.
 *
 * Why the profile must be edited: other plugins' enable state is determined only by the loader's
 * patch rows (`{ id, disabled }`); a plugin package cannot change other plugins. This matches the
 * official plugin-manager (`packages/boot/plugin-manager/src/patch.ts:22-76`: read the patch file →
 * modify/add a row → persist with `writeFileAtomic`). The only difference is that we don't need the
 * whole YAML tree: we touch only the `disabled` rows of these 6 ids and leave everything else
 * **as is** (comments included).
 */
import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

/** Official plugins that can be toggled on this page (order matches the UI). */
export const PANEL_PLUGINS = [
  // defaultDisabled = the default from this plugin's bundle patch; used when the profile has no
  // override row. Otherwise the UI would show a plugin that is off by default as "on", opposite
  // to the effective state.
  { id: 'ui-plugin-manager', label: '插件页', hint: '侧栏「插件」行 + 插件安装页', defaultDisabled: true },
  { id: 'entry-customization', label: '更多菜单', hint: '侧栏 / 会话 / 右栏的「更多」；依赖插件页，必须一起停', defaultDisabled: true },
  { id: 'ui-schedule', label: '自动化任务', hint: '侧栏「自动化任务」行与任务页', defaultDisabled: true },
  { id: 'ui-settings-account', label: '账号页', hint: '设置「账号」；每轮拉 profile/balance 的消费方', defaultDisabled: true },
  { id: 'account-controller', label: '账号 RPC', hint: '账号页的 RPC 后端，页面停了它就是空转', defaultDisabled: true },
  { id: 'deepseek-account', label: '账号 Host', hint: '真正发 HTTP 的一层；⚠️ 停止前必须把默认模型切到 deepseek-official', defaultDisabled: false },

  // ── Telemetry / feedback / session-log upload (privacy-related, all off by default) ──
  {
    id: 'desktop-product-telemetry',
    label: '产品遥测（Host）',
    hint: 'OTel 上报宿主侧产品指标；官方默认只在 desktop profile 启用',
    defaultDisabled: true,
  },
  {
    id: 'product-analytics',
    label: '产品分析（客户端）',
    hint: '上报客户端行为事件；官方默认只在 desktop profile 启用',
    defaultDisabled: true,
  },
  {
    id: 'session-log-deepseek',
    label: 'Session Log 上报',
    hint: '把会话日志上传到 DeepSeek（「在使用官方模型 API 时上传」那个开关真正生效的一层）',
    defaultDisabled: true,
  },
  {
    id: 'ui-settings-session-log',
    label: 'Session Log 开关 UI',
    hint: '设置里「在使用官方模型 API 时上传 Session Log」那一行',
    defaultDisabled: true,
  },
  {
    id: 'message-feedback',
    label: '消息反馈（Host）',
    hint: '点赞/点踩与 /feedback 的存储与上报',
    defaultDisabled: true,
  },
  {
    id: 'ui-message-feedback',
    label: '消息反馈（UI）',
    hint: '消息操作条上的点赞/点踩与反馈弹窗',
    defaultDisabled: true,
  },
  // Note: session-log-download (local export, stays entirely local) is **not in this list** —
  // users only want switches related to uploads; it stays enabled by default.
] as const

/**
 * Dependencies: `entry-customization` injects `pluginNavigation`, which is provided by
 * `ui-plugin-manager`. Disabling only the latter leaves the former pending forever, and the
 * Web startup audit treats pending as failure (`1 entry did not activate / waiting for service:
 * pluginNavigation`).
 */
const PANEL_REQUIRES: Record<string, string> = {
  'entry-customization': 'ui-plugin-manager',
  // Both UI rows consume a Host-side service; disabling only the Host leaves them pending
  // (the startup audit counts that as failure).
  'ui-settings-session-log': 'session-log-deepseek',
  'ui-message-feedback': 'message-feedback',
}

/** Entries that depend on an id and must also be disabled when that id is disabled. */
function dependentsOf(id: string): string[] {
  return Object.entries(PANEL_REQUIRES).filter(([, needs]) => needs === id).map(([dependent]) => dependent)
}

/** Resolve the profile's patch file path (service first, then CLI args, finally fall back to web). */
export function resolvePatchPath(ctx: { get?: (name: string) => unknown }): string | undefined {
  try {
    const profile = ctx.get?.('profile') as { patchPath?: unknown } | undefined
    if (profile !== undefined && typeof profile.patchPath === 'string' && profile.patchPath !== '') {
      return profile.patchPath
    }
  } catch {
    // Reading an undeclared service throws: ignore and fall back to CLI detection
  }
  const argv = process.argv
  const index = argv.findIndex(arg => arg === '--profile')
  const raw = index >= 0 ? argv[index + 1] : undefined
  const name = typeof raw === 'string' && raw !== '' ? raw : 'web'
  const path = join(homedir(), '.dsh', 'profiles', name, 'cordis.patch.yml')
  if (existsSync(path)) return path
  const fallback = join(homedir(), '.dsh', 'profiles', 'web', 'cordis.patch.yml')
  return existsSync(fallback) ? fallback : path
}

interface RowState { disabled: boolean; start: number; end: number }

/** Find the `- id: <id>` patch row in the text and read its disabled flag and line range. */
function findRow(lines: string[], id: string): RowState | undefined {
  const header = new RegExp(`^\\s*-\\s*id:\\s*["']?${id}["']?\\s*$`)
  for (let i = 0; i < lines.length; i++) {
    if (!header.test(lines[i] ?? '')) continue
    // Row block: until the next same-level `- ` entry (or EOF)
    let end = lines.length
    for (let j = i + 1; j < lines.length; j++) {
      const line = lines[j] ?? ''
      if (/^\s*-\s+\S/.test(line) || /^\S/.test(line)) { end = j; break }
    }
    let disabled = false
    for (let j = i + 1; j < end; j++) {
      const match = /^\s*disabled:\s*(true|false)\s*$/.exec(lines[j] ?? '')
      if (match !== null) disabled = match[1] === 'true'
    }
    return { disabled, start: i, end }
  }
  return undefined
}

/** Effective state of an id: profile override if present, otherwise the bundle default. */
export function effectivePanelDisabled(id: string, overrides: Record<string, boolean | undefined>): boolean | undefined {
  const override = overrides[id]
  if (override !== undefined) return override
  return PANEL_PLUGINS.find(plugin => plugin.id === id)?.defaultDisabled
}

/**
 * Self-heal: if a provider is explicitly disabled but an entry depending on it is not explicitly
 * disabled, add an explicit disable for that entry; otherwise the next startup fails with pending.
 * Returns the ids that were fixed.
 */
export function healPanelDependencies(patchPath: string): string[] {
  let text = ''
  try { text = readFileSync(patchPath, 'utf8') } catch { return [] }
  const lines = text.split(/\r?\n/)
  const healed: string[] = []
  for (const [dependent, needs] of Object.entries(PANEL_REQUIRES)) {
    const providerRow = findRow(lines, needs)
    const dependentRow = findRow(lines, dependent)
    if (providerRow?.disabled !== true) continue
    if (dependentRow?.disabled === true) continue
    writePanelOverride(patchPath, dependent, false)
    healed.push(dependent)
  }
  return healed
}

/** Read the current **user override** state: whether each id is explicitly disabled by the profile (no row = no override). */
export function readPanelOverrides(patchPath: string): Record<string, boolean | undefined> {
  let text = ''
  try { text = readFileSync(patchPath, 'utf8') } catch { text = '' }
  const lines = text.split(/\r?\n/)
  const result: Record<string, boolean | undefined> = {}
  for (const plugin of PANEL_PLUGINS) result[plugin.id] = findRow(lines, plugin.id)?.disabled
  return result
}

/**
 * Write an override: `enabled === false` → `disabled: true`; `true` → `disabled: false`.
 * Only this row block is changed; all other bytes stay as is; replaced atomically via tmp + rename.
 */
export function writePanelOverride(patchPath: string, id: string, enabled: boolean): void {
  // Handle dependencies in pairs so we never end up with "provider stopped, dependents still on"
  const also: Array<{ id: string; enabled: boolean }> = []
  if (!enabled) {
    for (const dependent of dependentsOf(id)) also.push({ id: dependent, enabled: false })
  } else {
    const needs = PANEL_REQUIRES[id]
    if (needs !== undefined) also.push({ id: needs, enabled: true })
  }
  writePanelRow(patchPath, id, enabled)
  for (const extra of also) writePanelRow(patchPath, extra.id, extra.enabled)
}

/** Default state of the id in the bundle patch (the value used when not overridden). */
function defaultDisabledOf(id: string): boolean | undefined {
  return PANEL_PLUGINS.find(plugin => plugin.id === id)?.defaultDisabled
}

/**
 * Write a single `{ id, disabled }` row.
 *
 * **If it matches the bundle default, do not write it — delete any existing row instead** — this
 * way the profile keeps only "user changed" overrides, and uninstalling this plugin won't leave a
 * pile of `disabled: true` rows that permanently turn off official plugins.
 */
function writePanelRow(patchPath: string, id: string, enabled: boolean): void {
  const desired = !enabled
  const fallback = defaultDisabledOf(id)
  if (fallback !== undefined && desired === fallback) {
    removePanelRow(patchPath, id)
    return
  }
  let text = ''
  try { text = readFileSync(patchPath, 'utf8') } catch { text = '' }
  if (text.trim() === '') text = '[]\n'
  const lines = text.split(/\r?\n/)
  if (lines[lines.length - 1] === '') lines.pop()
  const row = findRow(lines, id)

  if (row === undefined) {
    lines.push(`- id: ${id}`, `  disabled: ${String(desired)}`)
  } else {
    let replaced = false
    for (let j = row.start + 1; j < row.end; j++) {
      if (/^\s*disabled:\s*(true|false)\s*$/.test(lines[j] ?? '')) {
        lines[j] = `  disabled: ${String(desired)}`
        replaced = true
      }
    }
    if (!replaced) lines.splice(row.start + 1, 0, `  disabled: ${String(desired)}`)
  }

  writeAtomic(patchPath, lines)
}

/** Delete the whole patch row block for an id (no-op if absent). */
export function removePanelRow(patchPath: string, id: string): boolean {
  let text = ''
  try { text = readFileSync(patchPath, 'utf8') } catch { return false }
  const lines = text.split(/\r?\n/)
  if (lines[lines.length - 1] === '') lines.pop()
  const row = findRow(lines, id)
  if (row === undefined) return false
  lines.splice(row.start, row.end - row.start)
  writeAtomic(patchPath, lines)
  return true
}

/** Remove **all** switch rows written by this plugin (used to restore official defaults after uninstall). Returns the removed ids. */
export function clearPanelOverrides(patchPath: string): string[] {
  const removed: string[] = []
  for (const plugin of PANEL_PLUGINS) {
    if (removePanelRow(patchPath, plugin.id)) removed.push(plugin.id)
  }
  return removed
}

/** Atomic write-back (tmp + rename). */
function writeAtomic(patchPath: string, lines: string[]): void {
  const next = `${lines.join('\n')}\n`
  const tmp = `${patchPath}.rune.tmp`
  writeFileSync(tmp, next, 'utf8')
  renameSync(tmp, patchPath)
}
