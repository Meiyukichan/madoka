/**
 * Tiny helpers for JSON route responses.
 * Host-side handlers hold the raw `ServerResponse`, so they must guard `headersSent` themselves.
 * @module dsh-magica-rune/router
 */

import type { ServerResponse } from 'node:http'

/** Write a JSON response (skipped if headers were already sent). */
export function sendJson(res: ServerResponse, status: number, payload: unknown): void {
  if (res.headersSent) return
  const body = JSON.stringify(payload)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(body),
    'cache-control': 'no-store',
  })
  res.end(body)
}

/** Write a plain-text response (skipped if headers were already sent). */
export function sendText(res: ServerResponse, status: number, text: string): void {
  if (res.headersSent) return
  res.writeHead(status, { 'content-type': 'text/plain; charset=utf-8' })
  res.end(text)
}

/** 405 with an Allow header. */
export function sendMethodNotAllowed(res: ServerResponse, allow: string): void {
  if (res.headersSent) return
  res.writeHead(405, { allow, 'content-type': 'text/plain; charset=utf-8' })
  res.end('Method Not Allowed')
}
