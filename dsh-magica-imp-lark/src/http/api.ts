/**
 * 设置页用 HTTP API：真实读取/修改 lark 应用状态，并支持扫码建应用。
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

export interface ApiDeps {
  readonly appId: string
  readonly apps: LarkAppsStore
  readonly sessions: SessionStore
  readonly runtime: LarkRuntime
  readonly registrar: AppRegistrar
  readonly log?: (level: 'info' | 'warn', event: string, detail: string) => void
  readonly bindAssistant?: (chatId: string) => Promise<{ ok: boolean; trackId?: string; error?: string }>
  readonly listSkills?: () => Promise<readonly { name: string; description: string }[]>
}

export function createApiHandler(deps: ApiDeps): (req: IncomingMessage, res: ServerResponse) => void {
  return (req, res) => {
    void (async () => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1')
      const path = url.pathname.replace(/\/+$/, '')
      const method = req.method ?? 'GET'
      const body = method === 'POST' ? await readJson(req) : {}
      const appId = deps.runtime.appId ?? deps.appId

      if (method === 'GET' && path.endsWith('/state')) {
        return send(res, 200, state(deps, appId))
      }
      if (method === 'GET' && path.endsWith('/skills')) {
        const skills = deps.listSkills === undefined ? [] : await deps.listSkills()
        return send(res, 200, { ok: true, skills })
      }
      if (method === 'POST' && path.endsWith('/connect')) {
        const ok = await deps.runtime.connect(appId)
        return send(res, ok ? 200 : 500, { ok, error: deps.runtime.lastError })
      }
      if (method === 'POST' && path.endsWith('/disconnect')) {
        deps.runtime.disconnect()
        return send(res, 200, { ok: true })
      }
      if (method === 'POST' && path.endsWith('/reconnect')) {
        const ok = await deps.runtime.reconnect()
        return send(res, ok ? 200 : 500, { ok, error: deps.runtime.lastError })
      }
      if (method === 'POST' && path.endsWith('/edit')) {
        const label = typeof body['label'] === 'string' ? body['label'].trim() : ''
        if (label === '') return send(res, 400, { ok: false, error: 'label-required' })
        const secret = deps.apps.secretOf(appId)
        if (secret === undefined) return send(res, 404, { ok: false, error: 'app-not-found' })
        deps.apps.upsert({ appId, secret, label })
        return send(res, 200, { ok: true, state: state(deps, appId) })
      }
      if (method === 'POST' && path.endsWith('/allowlist')) {
        const ids = Array.isArray(body['ids']) ? body['ids'].map(String) : []
        if (deps.apps.get(appId) === undefined) return send(res, 404, { ok: false, error: 'app-not-found' })
        deps.apps.setAllowlist(appId, ids)
        return send(res, 200, { ok: true, state: state(deps, appId) })
      }
      if (method === 'POST' && path.endsWith('/delete')) {
        deps.runtime.disconnect()
        deps.apps.remove(appId)
        for (const session in deps.sessions.list(appId)) void session
        for (const session of deps.sessions.list(appId)) {
          deps.sessions.retire({ appId: session.appId, chatId: session.chatId })
        }
        deps.log?.('info', 'lark-app-deleted', appId)
        return send(res, 200, { ok: true })
      }
      if (method === 'POST' && path.endsWith('/assistant/update')) {
        const secret = deps.apps.secretOf(appId)
        if (secret === undefined) return send(res, 404, { ok: false, error: 'app-not-found' })
        const label = typeof body['name'] === 'string' && body['name'].trim() !== ''
          ? body['name'].trim()
          : deps.apps.get(appId)?.label
        deps.apps.upsert({
          appId,
          secret,
          ...(label === undefined ? {} : { label }),
          ...(typeof body['persona'] === 'string' ? { persona: body['persona'] } : {}),
          ...(Array.isArray(body['skills']) ? { skills: body['skills'].map(String) } : {}),
        })
        return send(res, 200, { ok: true, state: state(deps, appId) })
      }
      if (method === 'POST' && path.endsWith('/assistant/create-start')) {
        const snapshot = await deps.registrar.start({
          ...(typeof body['name'] === 'string' && body['name'].trim() !== '' ? { name: body['name'].trim() } : {}),
          ...(typeof body['persona'] === 'string' ? { persona: body['persona'] } : {}),
          ...(Array.isArray(body['skills']) ? { skills: body['skills'].map(String) } : {}),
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
          const chatId = typeof body['chatId'] === 'string' ? body['chatId'].trim() : ''
          if (chatId === '') return send(res, 400, { ok: false, error: 'chatId-required' })
          if (deps.bindAssistant === undefined) return send(res, 501, { ok: false, error: 'unsupported' })
          const bound = await deps.bindAssistant(chatId)
          return send(res, bound.ok ? 200 : 500, bound)
        }
        return send(res, 400, { ok: false, error: 'unknown-action' })
      }
      return send(res, 404, { ok: false, error: 'not-found' })
    })().catch(error => {
      deps.log?.('warn', 'lark-api-failed', error instanceof Error ? error.message : String(error))
      if (!res.headersSent) send(res, 500, { ok: false, error: 'internal' })
    })
  }
}

function state(deps: ApiDeps, appId: string): Record<string, unknown> {
  const app = deps.apps.get(appId)
  const sessions = deps.sessions.list(appId)
  return {
    appId,
    hasApp: app !== undefined,
    label: app?.label ?? '未命名应用',
    connected: deps.runtime.connected,
    error: deps.runtime.lastError,
    allowlist: app?.allowlist ?? [],
    persona: app?.persona ?? '',
    skills: app?.skills ?? [],
    sessions: sessions.length,
    chats: sessions.slice(0, 20).map(session => ({ chatId: session.chatId, chatType: session.chatType, retired: session.retired })),
  }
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
