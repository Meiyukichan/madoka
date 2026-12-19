/**
 * lark configuration: everything has a default; `root` can be overridden (for tests).
 *
 * @module dsh-magica-imp-lark/config
 */
import { larkRoot } from './store/paths.ts'

export interface LarkConfig {
  /** Overrides the storage root; defaults to `$DSH_HOME/storages/lark`. */
  readonly root?: string
  /** Feishu app appId (plaintext). */
  readonly appId?: string
  /** Feishu app appSecret; supplied at runtime by host credentials or the settings file. */
  readonly appSecret?: string
  /** Open platform domain: `feishu` (open.feishu.cn) or `lark` (open.larksuite.com). */
  readonly domain?: 'feishu' | 'lark'
  /**
   * Optional WebSocket/event-gateway domain override, e.g. `http://127.0.0.1:3999`.
   * The SDK resolves its WS endpoint from this domain and then connects to the URL it returns;
   * REST calls and outbound messages still use `baseUrl` chosen by `domain`.
   * Used for a local mock Lark WS in tests; production leaves it unset.
   */
  readonly wsDomain?: string
  /** imp template label; defaults to `lark`. */
  readonly label?: string
  /** Callback route prefix; defaults to `/plugins/dsh-magica-imp-lark`. */
  readonly eventPath?: string
  /** Maximum attachments per message; defaults to 10. */
  readonly maxAttachments?: number
  /** Maximum size per attachment (bytes); defaults to 50MB. */
  readonly maxAttachmentBytes?: number
  /**
   * Dev only: expose `POST /lark-api/dev/inject` so scripts can feed an inbound message straight to lark,
   * using the same ingest pipeline as Feishu push. Off by default (`DSH_LARK_DEV_INJECT=1` enables it).
   */
  readonly devInject?: boolean
  /** Backfill history using each track's time cursor after reconnect; on by default. */
  readonly historyBackfill?: boolean
  /**
   * Direct-message reminder period: attach a `<reminder>` note to the comment every N user messages; `0` disables it. Defaults to 10.
   *
   * Direct messages are sparse, so a count-based reminder does not feel noisy.
   */
  readonly reminderP2pEvery?: number
  /**
   * Group-chat reminder period; defaults to 20.
   *
   * Group messages are dense, so the direct-message value of 5 would spam the group — that is why the two are configured separately.
   */
  readonly reminderGroupEvery?: number
  /** Custom reminder text (without the `<reminder>` tags); defaults to the host's built-in text. */
  readonly reminderText?: string
}

export interface ResolvedLarkConfig {
  readonly root: string
  readonly appId?: string
  readonly appSecret?: string
  readonly domain: 'feishu' | 'lark'
  readonly baseUrl: string
  /** WebSocket/event-gateway domain; defaults to `baseUrl`. */
  readonly wsBaseUrl: string
  readonly label: string
  readonly eventPath: string
  readonly maxAttachments: number
  readonly maxAttachmentBytes: number
  readonly devInject: boolean
  readonly historyBackfill: boolean
  readonly reminderP2pEvery: number
  readonly reminderGroupEvery: number
  readonly reminderText?: string
}

export const DEFAULT_DOMAIN: 'feishu' | 'lark' = 'feishu'
export const DEFAULT_LABEL = 'lark'
export const DEFAULT_EVENT_PATH = '/plugins/dsh-magica-imp-lark'
export const DEFAULT_MAX_ATTACHMENTS = 10
export const DEFAULT_MAX_ATTACHMENT_BYTES = 50 * 1024 * 1024
export const DEFAULT_REMINDER_P2P_EVERY = 10
export const DEFAULT_REMINDER_GROUP_EVERY = 20

export function resolveConfig(config: LarkConfig = {}): ResolvedLarkConfig {
  const domain = config.domain ?? DEFAULT_DOMAIN
  const baseUrl = domain === 'lark' ? 'https://open.larksuite.com' : 'https://open.feishu.cn'
  return {
    root: larkRoot(config.root),
    ...(config.appId === undefined ? {} : { appId: config.appId }),
    ...(config.appSecret === undefined ? {} : { appSecret: config.appSecret }),
    domain,
    baseUrl,
    wsBaseUrl: normalizeWsDomain(config.wsDomain, baseUrl),
    label: config.label ?? DEFAULT_LABEL,
    eventPath: normalizePath(config.eventPath ?? DEFAULT_EVENT_PATH),
    maxAttachments: positive(config.maxAttachments, DEFAULT_MAX_ATTACHMENTS),
    maxAttachmentBytes: positive(config.maxAttachmentBytes, DEFAULT_MAX_ATTACHMENT_BYTES),
    devInject: config.devInject ?? process.env['DSH_LARK_DEV_INJECT'] === '1',
    historyBackfill: config.historyBackfill ?? true,
    // 0 is a valid value (disables reminders), so validate as "non-negative", not "positive".
    reminderP2pEvery: nonNegative(config.reminderP2pEvery, DEFAULT_REMINDER_P2P_EVERY),
    reminderGroupEvery: nonNegative(config.reminderGroupEvery, DEFAULT_REMINDER_GROUP_EVERY),
    ...(config.reminderText === undefined || config.reminderText.trim() === '' ? {} : { reminderText: config.reminderText }),
  }
}

function positive(value: number | undefined, fallback: number): number {
  return value !== undefined && Number.isFinite(value) && value > 0 ? Math.floor(value) : fallback
}

function nonNegative(value: number | undefined, fallback: number): number {
  return value !== undefined && Number.isFinite(value) && value >= 0 ? Math.floor(value) : fallback
}

function normalizePath(value: string): string {
  const trimmed = value.trim()
  if (trimmed === '') return DEFAULT_EVENT_PATH
  return trimmed.startsWith('/') ? trimmed.replace(/\/+$/, '') : `/${trimmed.replace(/\/+$/, '')}`
}

function normalizeWsDomain(value: string | undefined, fallback: string): string {
  const trimmed = value?.trim() ?? ''
  if (trimmed === '') return fallback
  const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed) ? trimmed : `http://${trimmed}`
  return withScheme.replace(/\/+$/, '')
}
