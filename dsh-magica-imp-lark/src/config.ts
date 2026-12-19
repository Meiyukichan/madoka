/**
 * lark 的配置：全部有默认值，`root` 可覆盖（测试用）。
 *
 * @module dsh-magica-imp-lark/config
 */
import { larkRoot } from './store/paths.ts'

export interface LarkConfig {
  /** 覆盖存储根；缺省 `$DSH_HOME/storages/lark`。 */
  readonly root?: string
  /** 飞书应用 appId（明文）。 */
  readonly appId?: string
  /** 飞书应用 appSecret；运行期由宿主凭据或 settings 文件提供。 */
  readonly appSecret?: string
  /** 开放平台域名：`feishu`（open.feishu.cn）或 `lark`（open.larksuite.com）。 */
  readonly domain?: 'feishu' | 'lark'
  /**
   * 可选的 WebSocket/事件网关域名覆盖，例如 `http://127.0.0.1:3999`。
   * SDK 用这个域名解析 WS endpoint，再连接返回的 URL；REST 与出向仍使用 `domain` 选出的 `baseUrl`。
   * 用于本地 mock Lark WS 测试；生产不设置。
   */
  readonly wsDomain?: string
  /** imp 模板 label；缺省 `lark`。 */
  readonly label?: string
  /** 回调路由前缀；缺省 `/plugins/dsh-magica-imp-lark`。 */
  readonly eventPath?: string
  /** 单条消息最多几个附件；缺省 10。 */
  readonly maxAttachments?: number
  /** 单个附件大小上限（字节）；缺省 50MB。 */
  readonly maxAttachmentBytes?: number
  /**
   * 开发用：开放 `POST /lark-api/dev/inject`，让脚本把一条入向消息直接喂给 lark，
   * 与飞书推送走同一条 ingest 链路。缺省关闭（`DSH_LARK_DEV_INJECT=1` 可打开）。
   */
  readonly devInject?: boolean
  /** 重连后按 track 的时间游标补历史消息；缺省开启。 */
  readonly historyBackfill?: boolean
  /**
   * 单聊的提醒周期：每 N 条用户消息给评论挂一次 `<reminder>` 附注；`0` 关闭。缺省 10。
   *
   * 单聊消息稀，按条数提醒不会显得吵。
   */
  readonly reminderP2pEvery?: number
  /**
   * 群聊的提醒周期；缺省 20。
   *
   * 群消息密，用单聊的 5 会在群里变成刷屏——两档分开配就是为这个。
   */
  readonly reminderGroupEvery?: number
  /** 自定义提醒正文（不含 `<reminder>` 标签）；缺省用宿主内置文案。 */
  readonly reminderText?: string
}

export interface ResolvedLarkConfig {
  readonly root: string
  readonly appId?: string
  readonly appSecret?: string
  readonly domain: 'feishu' | 'lark'
  readonly baseUrl: string
  /** WebSocket/事件网关域名；默认等于 `baseUrl`。 */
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
    // 0 是合法值（关闭提醒），所以用「非负」而不是「正数」校验。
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
