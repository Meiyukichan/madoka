/**
 * 飞书 API 客户端：tenant_access_token 缓存 + 通用 JSON 调用。
 *
 * @module dsh-magica-imp-lark/lark/client
 */
export interface LarkClientOptions {
  readonly baseUrl: string
  readonly appId: string
  readonly appSecret: string
  readonly fetchImpl?: typeof fetch
  readonly now?: () => number
}

export interface LarkResponse<T = unknown> {
  readonly code: number
  readonly msg: string
  readonly data?: T
}

export class LarkClient {
  /**
   * 自己的应用 id（`cli_…`）。
   *
   * 历史回填里机器人消息的 `sender.id` 是**应用 id**，用它剔除「自己发的消息」；
   * 同一个群里其他机器人的消息要保留（两个助手需要看见对方的发言）。
   */
  readonly appId: string
  private readonly options: LarkClientOptions
  private token: string | undefined
  private expiresAt = 0

  constructor(options: LarkClientOptions) {
    this.options = options
    this.appId = options.appId
  }

  /** 取 token；提前 2 分钟过期，避免边界失效。token 字段在响应顶层（不在 data 里）。 */
  async tenantToken(): Promise<string> {
    const now = this.options.now ?? (() => Date.now())
    if (this.token !== undefined && now() < this.expiresAt) return this.token
    const body = await this.request('POST', '/open-apis/auth/v3/tenant_access_token/internal',
      { app_id: this.options.appId, app_secret: this.options.appSecret }, false) as unknown as {
      code: number
      msg: string
      tenant_access_token?: string
      expire?: number
    }
    if (body.code !== 0 || body.tenant_access_token === undefined) {
      throw new Error(`lark token failed: ${String(body.code)} ${body.msg}`)
    }
    this.token = body.tenant_access_token
    this.expiresAt = now() + (Number(body.expire ?? 3600) - 120) * 1000
    return this.token
  }

  /** 调一个 open-apis 接口，返回 `{code,msg,data}`。 */
  async request<T>(
    method: string,
    path: string,
    payload?: unknown,
    withToken = true,
  ): Promise<LarkResponse<T>> {
    const headers: Record<string, string> = { 'content-type': 'application/json; charset=utf-8' }
    if (withToken) headers.authorization = `Bearer ${await this.tenantToken()}`
    const response = await (this.options.fetchImpl ?? fetch)(`${this.options.baseUrl}${path}`, {
      method,
      headers,
      ...(payload === undefined ? {} : { body: JSON.stringify(payload) }),
      signal: AbortSignal.timeout(20_000),
    })
    const body = await response.json() as LarkResponse<T>
    return body
  }

  /** 业务调用：非 0 code 直接抛错，简化上层。 */
  async call<T>(method: string, path: string, payload?: unknown): Promise<T | undefined> {
    const body = await this.request<T>(method, path, payload)
    if (body.code !== 0) throw new Error(`lark api ${path} failed: ${body.code} ${body.msg}`)
    return body.data
  }

  /**
   * 发消息的人叫什么：contact:user.base:readonly 权限没开时返回 undefined，
   * 调用方退回 open_id（不能因为拿不到名字就丢掉这条消息）。
   */
  /** Per-app `open_id` is only accepted here because the contact API keys on it. */
  async userName(openId: string): Promise<string | undefined> {
    try {
      const data = await this.call<{ user?: { name?: string } }>('GET', `/open-apis/contact/v3/users/${openId}?user_id_type=open_id`)
      const name = data?.user?.name?.trim()
      return name === undefined || name === '' ? undefined : name
    } catch {
      return undefined
    }
  }

  /**
   * Chat members keyed by `union_id`, so the key matches the sender key of a message
   * and the owner recorded on the assistant. `open_id` here would be per-app and
   * silently mismatch. Needs `im:chat.members:read`; returns an empty map otherwise.
   */
  async chatMembers(chatId: string): Promise<Map<string, string>> {
    const names = new Map<string, string>()
    try {
      const data = await this.call<{ items?: readonly { member_id?: string; name?: string }[] }>(
        'GET',
        `/open-apis/im/v1/chats/${chatId}/members?member_id_type=union_id&page_size=100`,
      )
      for (const item of data?.items ?? []) {
        const id = item.member_id?.trim()
        const name = item.name?.trim()
        if (id === undefined || id === '' || name === undefined || name === '') continue
        names.set(id, name)
      }
    } catch {
      // Missing permission or invisible chat: keep the map empty.
    }
    return names
  }

  /** Group owner (`union_id`); a direct chat has no owner, so this returns undefined. */
  async chatOwner(chatId: string): Promise<string | undefined> {
    try {
      const data = await this.call<{ owner_id?: string; chat_mode?: string }>(
        'GET',
        `/open-apis/im/v1/chats/${chatId}?member_id_type=union_id`,
      )
      const owner = data?.owner_id?.trim()
      return owner === undefined || owner === '' ? undefined : owner
    } catch {
      return undefined
    }
  }

  /** 机器人身份（/bot/v3/info，不需要额外权限）：open_id 就是平台侧的 bot id。 */
  async botInfo(): Promise<{ openId?: string; name?: string }> {
    try {
      // 这个接口的 `bot` 在响应**顶层**（不在 `data` 里），所以不能走 `call()`。
      const body = await this.request('GET', '/open-apis/bot/v3/info') as unknown as {
        bot?: { open_id?: string; app_name?: string }
      }
      const openId = body.bot?.open_id?.trim()
      const name = body.bot?.app_name?.trim()
      return {
        ...(openId === undefined || openId === '' ? {} : { openId }),
        ...(name === undefined || name === '' ? {} : { name }),
      }
    } catch {
      return {}
    }
  }

  /**
   * 应用所有者（/application/v6/applications/:app_id）。
   * 需要 `application:application:self_manage` 或 `admin:app.info:readonly`；没开权限返回 undefined。
   */
  async appOwner(): Promise<string | undefined> {
    try {
      const data = await this.call<{ app?: { owner?: { owner_id?: string }; owner_id?: string } }>(
        'GET',
        `/open-apis/application/v6/applications/${this.options.appId}?lang=zh_cn`,
      )
      const owner = data?.app?.owner?.owner_id ?? data?.app?.owner_id
      const trimmed = owner?.trim()
      return trimmed === undefined || trimmed === '' ? undefined : trimmed
    } catch {
      return undefined
    }
  }

  /** Group name; undefined for a direct chat. */
  async chatName(chatId: string): Promise<string | undefined> {
    try {
      const data = await this.call<{ name?: string; chat_mode?: string }>('GET', `/open-apis/im/v1/chats/${chatId}`)
      const name = data?.name?.trim()
      return name === undefined || name === '' ? undefined : name
    } catch (error) {
      // A failed lookup used to be silent, which made a skipped rename impossible to
      // tell apart from "the name has not changed". Say why it failed.
      console.warn(`[lark] chat name lookup failed for ${chatId}: ${error instanceof Error ? error.message : String(error)}`)
      return undefined
    }
  }
}
