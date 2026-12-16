/**
 * host 与 client 共用的 Pwa 桌面设置契约。
 *
 * 字段与 Rust 端 `~/.dsh/storages/dsh-pwa/settings.json` 对齐：
 * `{ barHeight, port, logo: { light, dark }, launchCommand }`。
 * 线上（HTTP GET/POST）使用扁平形状 `{ barHeight, port, logoLight, logoDark, launchCommand }`；
 * `normalizeStoredSettings` 同时接受两种形状以及 Rust 侧的历史别名，便于手改文件后热读。
 * @module dsh-magica-pwa/shared
 */

/** 前端 / HTTP / Rust 设置文件的统一语义形状。 */
export interface PwaSettings {
  /** 标题栏高度（逻辑像素），Rust 接受 [21, 64]。 */
  barHeight: number
  /** dsh web 端口，Rust 接受 [1, 65535]。 */
  port: number
  /** 浅色主题 Logo 绝对路径；空字符串 = 使用内置鲸鱼。 */
  logoLight: string
  /** 深色主题 Logo 绝对路径；空字符串 = 使用内置鲸鱼。 */
  logoDark: string
  /** 启动 dsh web 的命令；空字符串 = 使用 Rust 的默认命令。 */
  launchCommand: string
}

/** 设置路由（无前缀；exact 注册）。客户端与宿主共用，避免路径漂移。 */
export const PWA_ROUTE = '/pwa-desktop/settings'

export const PWA_MIN_BAR_HEIGHT = 21
export const PWA_MAX_BAR_HEIGHT = 64
export const PWA_MIN_PORT = 1
export const PWA_MAX_PORT = 65535

export const PWA_DEFAULT_BAR_HEIGHT = 32
export const PWA_DEFAULT_PORT = 3080
/** 仅作为输入框占位符；未配置时不落盘。 */
export const PWA_DEFAULT_LAUNCH_COMMAND = 'dsh web --port 3080 --no-open'

/** 缺省设置。 */
export const PWA_DEFAULT_SETTINGS: Readonly<PwaSettings> = Object.freeze({
  barHeight: PWA_DEFAULT_BAR_HEIGHT,
  port: PWA_DEFAULT_PORT,
  logoLight: '',
  logoDark: '',
  launchCommand: '',
})

/** 把数值夹到闭区间。 */
export function clampNumber(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value))
}

/** 普通对象判定（排除数组与 null）。 */
export function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function hasOwn(record: Record<string, unknown>, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(record, key)
}

function cleanText(value: unknown): string {
  return typeof value === 'string' ? value.trim() : ''
}

function numberEntry(record: Record<string, unknown>, keys: readonly string[]): { present: boolean; value?: number } {
  for (const key of keys) {
    if (!hasOwn(record, key)) continue
    const value = record[key]
    return {
      present: true,
      ...(typeof value === 'number' && Number.isFinite(value) ? { value } : {}),
    }
  }
  return { present: false }
}

function textEntry(record: Record<string, unknown>, keys: readonly string[]): string | undefined {
  for (const key of keys) {
    if (!hasOwn(record, key)) continue
    const value = record[key]
    return typeof value === 'string' ? value.trim() : undefined
  }
  return undefined
}

/** 从 launchCommand 里读 `--port <n>`（与 Rust 的 lenient 解析一致）。 */
function portFromCommand(command: string): number | undefined {
  const match = /--port\s*(\d+)/.exec(command)
  if (match?.[1] === undefined) return undefined
  const value = Number(match[1])
  if (!Number.isInteger(value) || value < PWA_MIN_PORT || value > PWA_MAX_PORT) return undefined
  return value
}

/**
 * 把磁盘上的设置对象（Rust 规范/别名形状）或 HTTP 扁平响应归一成 `PwaSettings`。
 * 任何字段缺失或非法都回落到默认值，不抛错。
 */
export function normalizeStoredSettings(raw: unknown): PwaSettings {
  if (!isPlainRecord(raw)) return { ...PWA_DEFAULT_SETTINGS }

  const barHeightEntry = numberEntry(raw, ['barHeight', 'bar_height'])
  const barHeight = barHeightEntry.value !== undefined
    && barHeightEntry.value >= PWA_MIN_BAR_HEIGHT
    && barHeightEntry.value <= PWA_MAX_BAR_HEIGHT
    ? barHeightEntry.value
    : PWA_DEFAULT_BAR_HEIGHT

  let logoLight = ''
  let logoDark = ''
  const logo = raw.logo
  if (isPlainRecord(logo)) {
    logoLight = cleanText(logo.light)
    logoDark = cleanText(logo.dark)
  } else if (typeof logo === 'string') {
    const shared = logo.trim()
    logoLight = shared
    logoDark = shared
  } else {
    logoLight = cleanText(raw.logoLight)
    logoDark = cleanText(raw.logoDark)
  }

  const launchCommand = textEntry(raw, ['launchCommand', 'launch_command', 'command', 'startupCommand']) ?? ''

  const portEntry = numberEntry(raw, ['port', 'dshPort', 'dsh_port'])
  let port = PWA_DEFAULT_PORT
  if (portEntry.value !== undefined
    && portEntry.value >= PWA_MIN_PORT
    && portEntry.value <= PWA_MAX_PORT) {
    port = Math.trunc(portEntry.value)
  } else if (!portEntry.present && launchCommand !== '') {
    port = portFromCommand(launchCommand) ?? PWA_DEFAULT_PORT
  }

  return { barHeight, port, logoLight, logoDark, launchCommand }
}
