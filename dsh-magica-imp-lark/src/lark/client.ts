/**
 * Feishu API client: tenant_access_token cache + generic JSON calls.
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
   * Our own app id (`cli_…`).
   *
   * In history backfill, a bot message's `sender.id` is the **app id**; use it to filter out "messages we sent".
   * Messages from other bots in the same group are kept (two assistants need to see each other's messages).
   */
  readonly appId: string
  private readonly options: LarkClientOptions
  private token: string | undefined
  private expiresAt = 0

  constructor(options: LarkClientOptions) {
    this.options = options
    this.appId = options.appId
  }

  /** Get a token; expires 2 minutes early to avoid boundary failures. The token field is at the response top level (not in data). */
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

  /** Call an open-apis endpoint and return `{code,msg,data}`. */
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

  /** Business call: throw directly on a non-zero code to simplify callers. */
  async call<T>(method: string, path: string, payload?: unknown): Promise<T | undefined> {
    const body = await this.request<T>(method, path, payload)
    if (body.code !== 0) throw new Error(`lark api ${path} failed: ${body.code} ${body.msg}`)
    return body.data
  }

  /**
   * What the message sender is called: returns undefined when the contact:user.base:readonly permission is not granted,
   * and the caller falls back to open_id (never drop the message just because no name is available).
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

  /** Bot identity (/bot/v3/info, needs no extra permission): open_id is the platform-side bot id. */
  async botInfo(): Promise<{ openId?: string; name?: string }> {
    try {
      // This endpoint's `bot` is at the **top level** of the response (not in `data`), so it cannot use `call()`.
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
   * App owner (/application/v6/applications/:app_id).
   * Needs `application:application:self_manage` or `admin:app.info:readonly`; returns undefined without permission.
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
