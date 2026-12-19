/**
 * Settings HTTP route: `GET/POST /pwa-desktop/settings`.
 *
 * Mounted with `ctx.webServer.register({ kind: 'exact', path, handler })` (see rune's
 * `/rune-ability/*` route and DSH `docs/subsystems/web-server.zh.md`); the client accesses the path
 * directly via same-origin `fetch`, with no extra prefix.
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
 * Build the webServer route handler (holds `ServerResponse` directly; everything is try/catch-guarded).
 * @param settingsFile - Settings file path (tests may point it at a temporary directory).
 * @returns `(req, res)` handler.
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
          // The connection is already gone; nothing left to do.
        }
      }
    }
  }
}
