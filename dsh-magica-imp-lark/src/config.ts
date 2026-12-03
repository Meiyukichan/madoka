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
}

export interface ResolvedLarkConfig {
  readonly root: string
  readonly appId?: string
  readonly appSecret?: string
  readonly domain: 'feishu' | 'lark'
  readonly baseUrl: string
  readonly label: string
  readonly eventPath: string
  readonly maxAttachments: number
  readonly maxAttachmentBytes: number
  readonly devInject: boolean
  readonly historyBackfill: boolean
}

export const DEFAULT_DOMAIN: 'feishu' | 'lark' = 'feishu'
export const DEFAULT_LABEL = 'lark'
export const DEFAULT_EVENT_PATH = '/plugins/dsh-magica-imp-lark'
export const DEFAULT_MAX_ATTACHMENTS = 10
export const DEFAULT_MAX_ATTACHMENT_BYTES = 50 * 1024 * 1024

export function resolveConfig(config: LarkConfig = {}): ResolvedLarkConfig {
  const domain = config.domain ?? DEFAULT_DOMAIN
  return {
    root: larkRoot(config.root),
    ...(config.appId === undefined ? {} : { appId: config.appId }),
    ...(config.appSecret === undefined ? {} : { appSecret: config.appSecret }),
    domain,
    baseUrl: domain === 'lark' ? 'https://open.larksuite.com' : 'https://open.feishu.cn',
    label: config.label ?? DEFAULT_LABEL,
    eventPath: normalizePath(config.eventPath ?? DEFAULT_EVENT_PATH),
    maxAttachments: positive(config.maxAttachments, DEFAULT_MAX_ATTACHMENTS),
    maxAttachmentBytes: positive(config.maxAttachmentBytes, DEFAULT_MAX_ATTACHMENT_BYTES),
    devInject: config.devInject ?? process.env['DSH_LARK_DEV_INJECT'] === '1',
    historyBackfill: config.historyBackfill ?? true,
  }
}

function positive(value: number | undefined, fallback: number): number {
  return value !== undefined && Number.isFinite(value) && value > 0 ? Math.floor(value) : fallback
}

function normalizePath(value: string): string {
  const trimmed = value.trim()
  if (trimmed === '') return DEFAULT_EVENT_PATH
  return trimmed.startsWith('/') ? trimmed.replace(/\/+$/, '') : `/${trimmed.replace(/\/+$/, '')}`
}
