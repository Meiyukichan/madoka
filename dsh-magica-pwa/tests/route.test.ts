/**
 * Settings HTTP route (real node:http server; verifies the client can access it via fetch).
 */
import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { createPwaSettingsHandler } from '../src/route.ts'
import { PWA_DEFAULT_SETTINGS, PWA_ROUTE } from '../src/shared.ts'

function tempDir(t: TestContext): string {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-pwa-route-'))
  t.after(() => { rmSync(dir, { recursive: true, force: true }) })
  return dir
}

test('GET/POST /pwa-desktop/settings 经真实 HTTP 往返，非法补丁返回 400', async (t) => {
  const dir = tempDir(t)
  const file = join(dir, 'settings.json')
  const server = createServer(createPwaSettingsHandler(file))
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => { resolve() })
  })
  t.after(() => {
    server.closeAllConnections()
    server.close()
  })

  const address = server.address()
  assert.ok(address !== null && typeof address === 'object')
  const base = `http://127.0.0.1:${address.port}`

  const initial = await fetch(`${base}${PWA_ROUTE}`)
  assert.equal(initial.status, 200)
  assert.deepEqual(await initial.json(), PWA_DEFAULT_SETTINGS)

  const saved = await fetch(`${base}${PWA_ROUTE}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ barHeight: 44, port: 4100, logoLight: 'C:/l.png' }),
  })
  assert.equal(saved.status, 200)
  assert.deepEqual(await saved.json(), {
    barHeight: 44,
    port: 4100,
    logoLight: 'C:/l.png',
    logoDark: '',
    launchCommand: '',
  })
  assert.equal(JSON.parse(readFileSync(file, 'utf8')).barHeight, 44)

  const invalid = await fetch(`${base}${PWA_ROUTE}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ port: 70000 }),
  })
  assert.equal(invalid.status, 400)

  const notAllowed = await fetch(`${base}${PWA_ROUTE}`, { method: 'DELETE' })
  assert.equal(notAllowed.status, 405)
})
