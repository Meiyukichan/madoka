/**
 * imp config: everything has a default; `root` honors only `DSH_HOME` (tests may override explicitly).
 *
 * Runtime settings live in `<root>/imp.settings.json` (read-only in this version; writes come in P1).
 *
 * @module dsh-magica-castboard/host/imp/config
 */
import { impRoot } from './storage/paths.ts'

export interface ImpConfig {
  /** Override the storage root; defaults to `$DSH_HOME/storages/imp`. For tests and migration only. */
  readonly root?: string
  /** Distillation interval (ms); default 1h, minimum 1min. */
  readonly distillIntervalMs?: number
  /** Initial tick delay (ms); default 15s. */
  readonly distillFirstDelayMs?: number
  /** Curator model `provider/model`; defaults to the host default model. */
  readonly curatorModel?: string
  /** Interaction polling interval (ms); default 5s, minimum 5s. */
  readonly interactionPollMs?: number
  /** Maximum attachments per message; default 10. */
  readonly maxAttachments?: number
  /** Maximum size per attachment (bytes); default 50MB. */
  readonly maxAttachmentBytes?: number
  /** Maximum items processed per distillation tick; default 200. */
  readonly maxBatchEntries?: number
  /** Local device identifier (`ip:port`), used as the issue's `assigneeInstance`; defaults to `DSH_IMP_DEVICE` or `127.0.0.1:0`. */
  readonly device?: string
  /** Base URL of the castboard interaction endpoint; no interaction polling by default. */
  readonly interactionBaseUrl?: string
  /** `issues.json` projection interval; default 5s. */
  readonly projectionIntervalMs?: number
}

export interface ResolvedConfig {
  readonly root: string
  readonly distillIntervalMs: number
  readonly distillFirstDelayMs: number
  readonly curatorModel?: string
  readonly interactionPollMs: number
  readonly maxAttachments: number
  readonly maxAttachmentBytes: number
  readonly maxBatchEntries: number
  readonly device: string
  readonly interactionBaseUrl?: string
  readonly projectionIntervalMs: number
}

export const DEFAULT_DISTILL_INTERVAL_MS = 60 * 60_000
export const MIN_DISTILL_INTERVAL_MS = 60_000
export const DEFAULT_DISTILL_FIRST_MS = 15_000
export const DEFAULT_INTERACTION_POLL_MS = 5_000
export const MIN_INTERACTION_POLL_MS = 5_000
export const DEFAULT_MAX_ATTACHMENTS = 10
export const DEFAULT_MAX_ATTACHMENT_BYTES = 50 * 1024 * 1024
export const DEFAULT_MAX_BATCH_ENTRIES = 200
export const DEFAULT_PROJECTION_INTERVAL_MS = 5_000

/** Merge with defaults; invalid values fall back to the default (warnings are logged by the caller). */
export function resolveConfig(
  config: ImpConfig = {},
  env: Record<string, string | undefined> = process.env,
): ResolvedConfig {
  const root = config.root !== undefined && config.root.trim() !== '' ? config.root.trim() : impRoot(env)
  return {
    root,
    distillIntervalMs: atLeast(config.distillIntervalMs ?? envMs(env['DSH_IMP_DISTILL_INTERVAL']) ?? DEFAULT_DISTILL_INTERVAL_MS, MIN_DISTILL_INTERVAL_MS),
    distillFirstDelayMs: Math.max(0, config.distillFirstDelayMs ?? envMs(env['DSH_IMP_DISTILL_FIRST']) ?? DEFAULT_DISTILL_FIRST_MS),
    ...(config.curatorModel !== undefined || env['DSH_IMP_DISTILL_MODEL'] !== undefined
      ? { curatorModel: config.curatorModel ?? env['DSH_IMP_DISTILL_MODEL'] }
      : {}),
    interactionPollMs: atLeast(config.interactionPollMs ?? DEFAULT_INTERACTION_POLL_MS, MIN_INTERACTION_POLL_MS),
    maxAttachments: config.maxAttachments ?? DEFAULT_MAX_ATTACHMENTS,
    maxAttachmentBytes: config.maxAttachmentBytes ?? DEFAULT_MAX_ATTACHMENT_BYTES,
    maxBatchEntries: config.maxBatchEntries ?? DEFAULT_MAX_BATCH_ENTRIES,
    device: config.device ?? env['DSH_IMP_DEVICE'] ?? '127.0.0.1:0',
    ...(config.interactionBaseUrl === undefined && env['DSH_IMP_INTERACTION_BASE'] === undefined
      ? {}
      : { interactionBaseUrl: config.interactionBaseUrl ?? env['DSH_IMP_INTERACTION_BASE'] }),
    projectionIntervalMs: config.projectionIntervalMs ?? DEFAULT_PROJECTION_INTERVAL_MS,
  }
}

/** `30s` / `10m` / `2h` / `1500` → ms; returns undefined when unrecognized. */
export function parseDurationMs(text: string | undefined): number | undefined {
  if (text === undefined) return undefined
  const value = text.trim().toLowerCase()
  if (value === '') return undefined
  const match = /^(\d+(?:\.\d+)?)\s*(ms|s|m|h)?$/.exec(value)
  if (match === null) return undefined
  const amount = Number(match[1])
  if (!Number.isFinite(amount)) return undefined
  const unit = match[2] ?? 'ms'
  const scale = unit === 'h' ? 3_600_000 : unit === 'm' ? 60_000 : unit === 's' ? 1_000 : 1
  return Math.floor(amount * scale)
}

function envMs(text: string | undefined): number | undefined {
  return parseDurationMs(text)
}

function atLeast(value: number, min: number): number {
  return Number.isFinite(value) ? Math.max(value, min) : min
}
