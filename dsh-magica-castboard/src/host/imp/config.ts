/**
 * imp 的配置：全部有默认值，`root` 只认 `DSH_HOME`（测试可显式覆盖）。
 *
 * 运行期设置落在 `<root>/imp.settings.json`（本版先只读，写入在 P1 接上）。
 *
 * @module dsh-magica-castboard/host/imp/config
 */
import { impRoot } from './storage/paths.ts'

export interface ImpConfig {
  /** 覆盖存储根；缺省 `$DSH_HOME/storages/imp`。只给测试与迁移用。 */
  readonly root?: string
  /** 蒸馏间隔（毫秒）；缺省 1h，下限 1min。 */
  readonly distillIntervalMs?: number
  /** 首拍延迟（毫秒）；缺省 15s。 */
  readonly distillFirstDelayMs?: number
  /** 馆长模型 `provider/model`；缺省走宿主默认模型。 */
  readonly curatorModel?: string
  /** 交互轮询间隔（毫秒）；缺省 5s，下限 5s。 */
  readonly interactionPollMs?: number
  /** 单条消息最多几个附件；缺省 10。 */
  readonly maxAttachments?: number
  /** 单个附件大小上限（字节）；缺省 50MB。 */
  readonly maxAttachmentBytes?: number
  /** 蒸馏单拍最多处理几条；缺省 200。 */
  readonly maxBatchEntries?: number
  /** 本机设备标识（`ip:port`），作为 issue 的 `assigneeInstance`；缺省 `DSH_IMP_DEVICE` 或 `127.0.0.1:0`。 */
  readonly device?: string
  /** castboard 交互端点的 base URL；缺省不轮询交互。 */
  readonly interactionBaseUrl?: string
  /** `issues.json` 投影间隔；缺省 5s。 */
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

/** 合并默认值；非法值回落到默认（记 warn 由调用方做）。 */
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

/** `30s` / `10m` / `2h` / `1500` → 毫秒；认不出返回 undefined。 */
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
