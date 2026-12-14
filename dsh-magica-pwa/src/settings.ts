/**
 * 宿主侧设置文件读写：`~/.dsh/storages/dsh-pwa/settings.json`。
 *
 * 规范结构（Rust 可读）：
 * `{ barHeight, port, logo?: { light, dark }, launchCommand }`。
 * 写入使用「临时文件 + rename」保证原子性；POST 前先读旧值再合并，避免前端只改一个字段时丢其它字段。
 * @module dsh-magica-pwa/settings
 */
import { randomBytes } from 'node:crypto'
import { mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, join } from 'node:path'

import {
  isPlainRecord,
  normalizeStoredSettings,
  PWA_DEFAULT_SETTINGS,
  PWA_MAX_BAR_HEIGHT,
  PWA_MAX_PORT,
  PWA_MIN_BAR_HEIGHT,
  PWA_MIN_PORT,
  type PwaSettings,
} from './shared.ts'

/** 用户主目录（Windows 优先 USERPROFILE，与 Rust 的 settings_path 对齐）。 */
export function userHomePath(): string {
  const profile = process.env.USERPROFILE
  return profile !== undefined && profile !== '' ? profile : homedir()
}

/** 设置文件路径；测试可传自定义 home。 */
export function pwaSettingsPath(home: string = userHomePath()): string {
  return join(home, '.dsh', 'storages', 'dsh-pwa', 'settings.json')
}

/** 请求体字段校验失败（宿主路由映射成 400，而不是 500）。 */
export class SettingsValidationError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'SettingsValidationError'
  }
}

/** 读设置文件；文件不存在 / 不是合法 JSON / 字段非法时回落默认值。 */
export function readSettingsFile(filePath: string): PwaSettings {
  try {
    const text = readFileSync(filePath, 'utf8').replace(/^\uFEFF/, '')
    return normalizeStoredSettings(JSON.parse(text) as unknown)
  } catch {
    return { ...PWA_DEFAULT_SETTINGS }
  }
}

function invalid(message: string): never {
  throw new SettingsValidationError(message)
}

/**
 * 校验 POST 补丁（只认扁平规范字段；未知字段忽略）。
 * 与任务约定一致：barHeight 为 22~64 的数字，port 为 1~65535 的整数，文本字段必须是字符串。
 */
export function validateSettingsPatch(raw: unknown): Partial<PwaSettings> {
  if (!isPlainRecord(raw)) invalid('body must be a JSON object')
  const patch: Partial<PwaSettings> = {}

  if (Object.prototype.hasOwnProperty.call(raw, 'barHeight')) {
    const value = raw.barHeight
    if (typeof value !== 'number' || !Number.isFinite(value)) invalid('barHeight must be a number')
    if (value < PWA_MIN_BAR_HEIGHT || value > PWA_MAX_BAR_HEIGHT) {
      invalid(`barHeight must be between ${PWA_MIN_BAR_HEIGHT} and ${PWA_MAX_BAR_HEIGHT}`)
    }
    patch.barHeight = value
  }

  if (Object.prototype.hasOwnProperty.call(raw, 'port')) {
    const value = raw.port
    if (typeof value !== 'number' || !Number.isInteger(value)) invalid('port must be an integer')
    if (value < PWA_MIN_PORT || value > PWA_MAX_PORT) {
      invalid(`port must be between ${PWA_MIN_PORT} and ${PWA_MAX_PORT}`)
    }
    patch.port = value
  }

  for (const key of ['logoLight', 'logoDark', 'launchCommand'] as const) {
    if (!Object.prototype.hasOwnProperty.call(raw, key)) continue
    const value = raw[key]
    if (typeof value !== 'string') invalid(`${key} must be a string`)
    patch[key] = value.trim()
  }

  return patch
}

/** 合并旧值与补丁。 */
export function mergeSettings(current: PwaSettings, patch: Partial<PwaSettings>): PwaSettings {
  return { ...current, ...patch }
}

/** 生成写入磁盘的 Rust 规范结构；logo 两个字段都为空时不写 logo 键。 */
export function serializeStoredSettings(settings: PwaSettings): Record<string, unknown> {
  const stored: Record<string, unknown> = {
    barHeight: settings.barHeight,
    port: settings.port,
  }
  if (settings.logoLight !== '' || settings.logoDark !== '') {
    stored.logo = { light: settings.logoLight, dark: settings.logoDark }
  }
  stored.launchCommand = settings.launchCommand
  return stored
}

/**
 * 读取旧值 → 校验补丁 → 合并 → 原子写回；返回写入后的完整设置。
 * 校验失败不会碰磁盘。
 */
export function updateSettingsFile(filePath: string, rawPatch: unknown): PwaSettings {
  const current = readSettingsFile(filePath)
  const patch = validateSettingsPatch(rawPatch)
  const next = mergeSettings(current, patch)
  const body = `${JSON.stringify(serializeStoredSettings(next), null, 2)}\n`
  const directory = dirname(filePath)
  mkdirSync(directory, { recursive: true })
  const temporary = join(directory, `.${basename(filePath)}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`)
  try {
    writeFileSync(temporary, body, 'utf8')
    renameSync(temporary, filePath)
  } catch (error) {
    try {
      unlinkSync(temporary)
    } catch {
      // 临时文件可能尚未创建；清理失败不覆盖原始错误。
    }
    throw error
  }
  return next
}
