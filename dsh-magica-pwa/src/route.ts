/**
 * 设置 HTTP 路由：`GET/POST /pwa-desktop/settings`。
 *
 * 用 `ctx.webServer.register({ kind: 'exact', path, handler })` 挂载（参见 rune 的
 * `/rune-ability/*` 路由与 DSH `docs/subsystems/web-server.zh.md`）；客户端同源 `fetch`
 * 直接访问该路径，不需要额外前缀。
 * @module dsh-magica-pwa/route
 */
import type { IncomingMessage, ServerResponse } from 'node:http'

import { readJsonBody, sendJson, sendMethodNotAllowed } from '@meiyukichan/dsh-magica-spellbook'

import { readSettingsFile, SettingsValidationError, updateSettingsFile } from './settings.ts'

const MAX_BODY_BYTES = 16 * 1024

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/**
 * 构造 webServer 路由处理器（直接持有 `ServerResponse`，内部全部 try/catch）。
 * @param settingsFile - 设置文件路径（测试可指向临时目录）。
 * @returns `(req, res)` 处理器。
 */
export function createPwaSettingsHandler(
  settingsFile: string,
): (request: IncomingMessage, response: ServerResponse) => Promise<void> {
  return async (request, response) => {
    try {
      if (request.method === 'GET') {
        sendJson(response, 200, readSettingsFile(settingsFile))
        return
      }

      if (request.method === 'POST') {
        let body: unknown
        try {
          body = await readJsonBody(request, MAX_BODY_BYTES)
        } catch (error) {
          sendJson(response, 400, { error: 'invalid body', message: errorMessage(error) })
          return
        }
        try {
          sendJson(response, 200, updateSettingsFile(settingsFile, body ?? {}))
        } catch (error) {
          if (error instanceof SettingsValidationError) {
            sendJson(response, 400, { error: 'invalid settings', message: error.message })
          } else {
            sendJson(response, 500, { error: 'settings write failed', message: errorMessage(error) })
          }
        }
        return
      }

      sendMethodNotAllowed(response, 'GET, POST')
    } catch (error) {
      if (!response.headersSent) {
        sendJson(response, 500, { error: 'internal', message: errorMessage(error) })
      } else if (!response.writableEnded) {
        try {
          response.end()
        } catch {
          // 连接已断开；没有可做的补救。
        }
      }
    }
  }
}
