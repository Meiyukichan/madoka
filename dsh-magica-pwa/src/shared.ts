/**
 * Pwa desktop settings contract shared by host and client.
 *
 * Fields align with the Rust side's `~/.dsh/storages/dsh-pwa/settings.json`:
 * `{ barHeight, port, logo: { light, dark }, launchCommand }`.
 * The wire format (HTTP GET/POST) uses the flat shape `{ barHeight, port, logoLight, logoDark, launchCommand }`;
 * `normalizeStoredSettings` accepts both shapes plus legacy aliases from the Rust side, so hand-edited files are picked up on hot reads.
 * @module dsh-magica-pwa/shared
 */

/** Unified semantic shape for the front end / HTTP / Rust settings file. */
export interface PwaSettings {
  /** Title bar height (logical pixels); Rust accepts [21, 64]. */
  barHeight: number
  /** dsh web port; Rust accepts [1, 65535]. */
  port: number
  /** Absolute path to the light-theme logo; empty string = use the built-in whale. */
  logoLight: string
  /** Absolute path to the dark-theme logo; empty string = use the built-in whale. */
  logoDark: string
  /** Command used to start dsh web; empty string = use Rust's default command. */
  launchCommand: string
}

/** Settings route (no prefix; registered as exact). Shared by client and host to avoid path drift. */
export const PWA_ROUTE = '/pwa-desktop/settings'

export const PWA_MIN_BAR_HEIGHT = 21
export const PWA_MAX_BAR_HEIGHT = 64
export const PWA_MIN_PORT = 1
export const PWA_MAX_PORT = 65535

export const PWA_DEFAULT_BAR_HEIGHT = 32
export const PWA_DEFAULT_PORT = 3080
/** Used only as the input placeholder; not persisted when unconfigured. */
export const PWA_DEFAULT_LAUNCH_COMMAND = 'dsh web --port 3080 --no-open'

/** Default settings. */
export const PWA_DEFAULT_SETTINGS: Readonly<PwaSettings> = Object.freeze({
  barHeight: PWA_DEFAULT_BAR_HEIGHT,
  port: PWA_DEFAULT_PORT,
  logoLight: '',
  logoDark: '',
  launchCommand: '',
})

/** Clamp a number to a closed interval. */
export function clampNumber(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value))
}

/** Plain-object check (excludes arrays and null). */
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

/** Read `--port <n>` from launchCommand (matches Rust's lenient parsing). */
function portFromCommand(command: string): number | undefined {
  const match = /--port\s*(\d+)/.exec(command)
  if (match?.[1] === undefined) return undefined
  const value = Number(match[1])
  if (!Number.isInteger(value) || value < PWA_MIN_PORT || value > PWA_MAX_PORT) return undefined
  return value
}

/**
 * Normalize a stored settings object (Rust canonical/alias shape) or an HTTP flat response into `PwaSettings`.
 * Any missing or invalid field falls back to the default without throwing.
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
