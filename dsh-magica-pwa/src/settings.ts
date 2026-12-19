/**
 * Host-side settings file read/write: `~/.dsh/storages/dsh-pwa/settings.json`.
 *
 * Canonical structure (readable by Rust):
 * `{ barHeight, port, logo?: { light, dark }, launchCommand }`.
 * Writes use "temp file + rename" for atomicity; POST reads the previous value and merges first, so a client changing one field does not lose the others.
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

/** User home directory (Windows prefers USERPROFILE; matches Rust's settings_path). */
export function userHomePath(): string {
  const profile = process.env.USERPROFILE
  return profile !== undefined && profile !== '' ? profile : homedir()
}

/** Settings file path; tests may pass a custom home. */
export function pwaSettingsPath(home: string = userHomePath()): string {
  return join(home, '.dsh', 'storages', 'dsh-pwa', 'settings.json')
}

/** Request body field validation failed (the host route maps this to 400, not 500). */
export class SettingsValidationError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'SettingsValidationError'
  }
}

/** Read the settings file; fall back to defaults when missing / invalid JSON / invalid fields. */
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
 * Validate a POST patch (only flat canonical fields; unknown fields are ignored).
 * Per the task convention: barHeight is a number in 21..64, port an integer in 1..65535, and text fields must be strings.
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

/** Merge the previous value with the patch. */
export function mergeSettings(current: PwaSettings, patch: Partial<PwaSettings>): PwaSettings {
  return { ...current, ...patch }
}

/** Build the Rust canonical structure for disk; omit the logo key when both logo fields are empty. */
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
 * Read previous value → validate patch → merge → atomic write-back; return the full settings after writing.
 * A validation failure never touches disk.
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
      // The temp file may not exist yet; a cleanup failure must not mask the original error.
    }
    throw error
  }
  return next
}
