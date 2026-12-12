/**
 * 设置页用 HTTP API：真实读取/修改 lark 应用状态（多助手）。
 *
 * 挂载：`ctx.webServer.register({ kind: 'prefix', path: '/lark-api' })`。
 * 浏览器同源请求自带 cookie，无需额外鉴权。
 *
 * @module dsh-magica-imp-lark/http/api
 */
import type { IncomingMessage, ServerResponse } from 'node:http'

import type { LarkAppsStore } from '../store/apps.ts'
import type { SessionStore } from '../store/sessions.ts'
import type { LarkRuntime } from '../runtime.ts'
import type { AppRegistrar, RegistrationSnapshot } from '../lark/register-app.ts'

export interface ApiProfile {
  readonly name: string
  readonly persona: string
  readonly skills: readonly { readonly name: string; readonly description: string }[]
}

/** 助手设定的读写一律走 imp（§4.5）；lark 不自己存一份。 */
export interface ApiProfileFace {
  read(impAppId: string): ApiProfile | undefined
  update(
    impAppId: string,
    patch: { name?: string; persona?: string; skills?: readonly { name: string; description: string }[] },
  ): Promise<{ ok: boolean; error?: string }>
}

export interface ApiDeps {
  readonly apps: LarkAppsStore
  readonly sessions: SessionStore
  readonly runtime: LarkRuntime
  readonly registrar: AppRegistrar
  readonly profiles?: ApiProfileFace
  /** 开发用：`POST /dev/inject` 把一条入向消息喂给 ingest（缺省关闭）。 */
  readonly devInject?: boolean
  readonly inject?: (input: {
    readonly appId?: string
    readonly chatId: string
    readonly chatType: 'p2p' | 'group'
    readonly text: string
    readonly messageId?: string
    readonly senderId?: string
    readonly senderName?: string
    /** 开发用：本地已下载好的附件（跳过飞书下载）。 */
    readonly attachments?: readonly { readonly kind: 'image' | 'file'; readonly path: string; readonly name?: string }[]
  }) => Promise<{ ok: boolean; error?: string; trackId?: string; duplicate?: boolean }>
  /** 开发用：模拟卡片点击。 */
  readonly cardAction?: (input: { appId?: string; payload: unknown }) => Promise<Record<string, unknown> | undefined>
  readonly log?: (level: 'info' | 'warn', event: string, detail: string) => void
  readonly bindAssistant?: (appId: string, chatId: string) => Promise<{ ok: boolean; trackId?: string; error?: string }>
  readonly listSkills?: () => Promise<readonly { name: string; description: string }[]>
}

export function createApiHandler(deps: ApiDeps): (req: IncomingMessage, res: ServerResponse) => void {
  return (req, res) => {
    void (async () => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1')
      const path = url.pathname.replace(/\/+$/, '')
      const method = req.method ?? 'GET'
      const body = method === 'POST' ? await readJson(req) : {}
      const appId = targetApp(deps, body, url)

      if (method === 'GET' && path.endsWith('/state')) {
        return send(res, 200, await state(deps))
      }
      if (method === 'GET' && path.endsWith('/skills')) {
        const skills = deps.listSkills === undefined ? [] : await deps.listSkills()
        return send(res, 200, { ok: true, skills })
      }
      if (method === 'POST' && path.endsWith('/connect')) {
        if (appId === undefined) return send(res, 404, { ok: false, error: 'no-app' })
        const ok = await deps.runtime.connect(appId)
        return send(res, ok ? 200 : 500, { ok, error: deps.runtime.errorOf(appId) })
      }
      if (method === 'POST' && path.endsWith('/disconnect')) {
        if (appId === undefined) return send(res, 404, { ok: false, error: 'no-app' })
        deps.runtime.disconnect(appId)
        return send(res, 200, { ok: true })
      }
      if (method === 'POST' && path.endsWith('/reconnect')) {
        if (appId === undefined) return send(res, 404, { ok: false, error: 'no-app' })
        const ok = await deps.runtime.reconnect(appId)
        return send(res, ok ? 200 : 500, { ok, error: deps.runtime.errorOf(appId) })
      }
      if (method === 'POST' && path.endsWith('/edit')) {
        if (appId === undefined) return send(res, 404, { ok: false, error: 'no-app' })
        const label = typeof body['label'] === 'string' ? body['label'].trim() : ''
        if (label === '') return send(res, 400, { ok: false, error: 'label-required' })
        const secret = deps.apps.secretOf(appId)
        if (secret === undefined) return send(res, 404, { ok: false, error: 'app-not-found' })
        deps.apps.upsert({ appId, secret, label })
        return send(res, 200, { ok: true, state: await state(deps) })
      }
      if (method === 'POST' && path.endsWith('/allowlist')) {
        if (appId === undefined) return send(res, 404, { ok: false, error: 'no-app' })
        const ids = Array.isArray(body['ids']) ? body['ids'].map(String) : []
        if (deps.apps.get(appId) === undefined) return send(res, 404, { ok: false, error: 'app-not-found' })
        deps.apps.setAllowlist(appId, ids)
        return send(res, 200, { ok: true, state: await state(deps) })
      }
      // 用户确认「白名单为空 = 任意飞书用户都能驱动本机 Agent」；确认前空名单不放行。
      if (method === 'POST' && path.endsWith('/acknowledge')) {
        if (appId === undefined) return send(res, 404, { ok: false, error: 'no-app' })
        if (deps.apps.get(appId) === undefined) return send(res, 404, { ok: false, error: 'app-not-found' })
        deps.apps.acknowledgeAllowlist(appId)
        deps.log?.('info', 'allowlist-acknowledged', appId)
        return send(res, 200, { ok: true, state: await state(deps) })
      }
      if (method === 'POST' && path.endsWith('/delete')) {
        if (appId === undefined) return send(res, 404, { ok: false, error: 'no-app' })
        deps.runtime.disconnect(appId)
        const removedChats = deps.sessions.removeApp(appId)
        deps.apps.remove(appId)
        deps.log?.('info', 'lark-app-deleted', `${appId} chats=${String(removedChats)}`)
        return send(res, 200, { ok: true, removedChats })
      }
      if (method === 'POST' && path.endsWith('/assistant/update')) {
        if (appId === undefined) return send(res, 404, { ok: false, error: 'no-app' })
        const record = deps.apps.get(appId)
        if (record === undefined) return send(res, 404, { ok: false, error: 'app-not-found' })
        if (record.impAppId === undefined) return send(res, 409, { ok: false, error: 'assistant-not-created' })
        if (deps.profiles === undefined) return send(res, 501, { ok: false, error: 'unsupported' })

        const updated = await deps.profiles.update(record.impAppId, {
          ...(typeof body['name'] === 'string' && body['name'].trim() !== '' ? { name: body['name'].trim() } : {}),
          ...(typeof body['persona'] === 'string' ? { persona: body['persona'] } : {}),
          ...(Array.isArray(body['skills']) ? { skills: skillsOf(body['skills']) } : {}),
        })
        if (!updated.ok) return send(res, 400, { ok: false, error: updated.error ?? 'update-failed' })
        return send(res, 200, { ok: true, state: await state(deps) })
      }
      if (method === 'POST' && path.endsWith('/assistant/create-start')) {
        const snapshot = await deps.registrar.start({
          ...(typeof body['name'] === 'string' && body['name'].trim() !== '' ? { name: body['name'].trim() } : {}),
          ...(typeof body['persona'] === 'string' ? { persona: body['persona'] } : {}),
          ...(Array.isArray(body['skills']) ? { skills: skillsOf(body['skills']) } : {}),
          // 创建向导里选「所有人可用」才传 true；缺省表示只用白名单。
          openToEveryone: body['openToEveryone'] === true,
        })
        return send(res, 200, { ok: true, ...snapshot })
      }
      if (method === 'GET' && path.endsWith('/assistant/create-status')) {
        const id = url.searchParams.get('id') ?? ''
        const snapshot = deps.registrar.status(id)
        if (snapshot === undefined) return send(res, 404, { ok: false, error: 'not-found' })
        return send(res, 200, { ok: true, ...snapshot } as RegistrationSnapshot & { ok: true })
      }
      if (method === 'POST' && path.endsWith('/assistant')) {
        const action = body['action']
        if (action === 'bind') {
          if (appId === undefined) return send(res, 404, { ok: false, error: 'no-app' })
          const chatId = typeof body['chatId'] === 'string' ? body['chatId'].trim() : ''
          if (chatId === '') return send(res, 400, { ok: false, error: 'chatId-required' })
          if (deps.bindAssistant === undefined) return send(res, 501, { ok: false, error: 'unsupported' })
          const bound = await deps.bindAssistant(appId, chatId)
          return send(res, bound.ok ? 200 : 500, bound)
        }
        return send(res, 400, { ok: false, error: 'unknown-action' })
      }
      // 开发用：脚本把一条入向消息喂给 lark（与飞书推送同一条 ingest 链路）。
      if (method === 'POST' && path.endsWith('/dev/inject')) {
        if (deps.devInject !== true || deps.inject === undefined) {
          return send(res, 404, { ok: false, error: 'dev-inject-disabled' })
        }
        const chatId = typeof body['chatId'] === 'string' ? body['chatId'].trim() : ''
        if (chatId === '') return send(res, 400, { ok: false, error: 'chatId-required' })
        const result = await deps.inject({
          ...(appId === undefined ? {} : { appId }),
          chatId,
          chatType: body['chatType'] === 'group' ? 'group' : 'p2p',
          text: typeof body['text'] === 'string' ? body['text'] : '',
          ...(typeof body['messageId'] === 'string' ? { messageId: body['messageId'] } : {}),
          ...(typeof body['senderId'] === 'string' ? { senderId: body['senderId'] } : {}),
          ...(typeof body['senderName'] === 'string' ? { senderName: body['senderName'] } : {}),
          ...(Array.isArray(body['attachments']) && body['attachments'].length > 0
            ? { attachments: body['attachments'] as { kind: 'image' | 'file'; path: string; name?: string }[] }
            : {}),
        })
        return send(res, result.ok ? 200 : 500, result)
      }
      // 开发用：模拟一次飞书卡片点击（走与真实回调完全相同的 `handleCardAction`）。
      if (method === 'POST' && path.endsWith('/dev/card')) {
        if (deps.devInject !== true || deps.cardAction === undefined) {
          return send(res, 404, { ok: false, error: 'dev-card-disabled' })
        }
        const card = await deps.cardAction({ ...(appId === undefined ? {} : { appId }), payload: body })
        return send(res, 200, { ok: true, card: card ?? null })
      }
      return send(res, 404, { ok: false, error: 'not-found' })
    })().catch(error => {
      deps.log?.('warn', 'lark-api-failed', error instanceof Error ? error.message : String(error))
      if (!res.headersSent) send(res, 500, { ok: false, error: 'internal' })
    })
  }
}

function targetApp(deps: ApiDeps, body: Record<string, unknown>, url: URL): string | undefined {
  const fromBody = typeof body['appId'] === 'string' ? body['appId'] : undefined
  const fromQuery = url.searchParams.get('appId') ?? undefined
  return fromBody ?? fromQuery ?? deps.apps.list()[0]?.appId
}

async function state(deps: ApiDeps): Promise<Record<string, unknown>> {
  const assistants = deps.apps.list().map(app => {
    const profile = app.impAppId === undefined ? undefined : deps.profiles?.read(app.impAppId)
    return {
      appId: app.appId,
      impAppId: app.impAppId,
      label: profile?.name ?? app.label ?? '未命名应用',
      connected: deps.runtime.isConnected(app.appId),
      error: deps.runtime.errorOf(app.appId),
      allowlist: app.allowlist ?? [],
      allowlistAcknowledged: app.allowlistAcknowledged ?? false,
      persona: profile?.persona ?? '',
      skills: (profile?.skills ?? []).map(skill => skill.name),
      sessions: deps.sessions.list(app.appId).length,
    }
  })
  return { assistants, activeAppId: deps.runtime.connectedIds()[0] }
}

/**
 * 技能带描述一起存：设置页列出技能时已经有 description，创建/更新助手时原样写入 `skills.json`。
 * 旧客户端可能仍只传名字，那种情况描述留空。
 */
export function skillsOf(value: readonly unknown[]): { name: string; description: string }[] {
  return value
    .map(item => {
      if (typeof item === 'string') return item.trim() === '' ? undefined : { name: item.trim(), description: '' }
      if (item === null || typeof item !== 'object') return undefined
      const record = item as { name?: unknown; description?: unknown }
      const name = typeof record.name === 'string' ? record.name.trim() : ''
      const description = typeof record.description === 'string' ? record.description.trim() : ''
      return name === '' ? undefined : { name, description }
    })
    .filter((skill): skill is { name: string; description: string } => skill !== undefined)
}

async function readJson(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = []
  for await (const chunk of req) chunks.push(Buffer.from(chunk))
  const text = Buffer.concat(chunks).toString('utf8').trim()
  if (text === '') return {}
  try {
    const parsed = JSON.parse(text) as unknown
    return typeof parsed === 'object' && parsed !== null ? parsed as Record<string, unknown> : {}
  } catch {
    return {}
  }
}

function send(res: ServerResponse, status: number, body: unknown): void {
  if (res.headersSent) return
  res.statusCode = status
  res.setHeader('content-type', 'application/json; charset=utf-8')
  res.setHeader('cache-control', 'no-store')
  res.end(JSON.stringify(body))
}
