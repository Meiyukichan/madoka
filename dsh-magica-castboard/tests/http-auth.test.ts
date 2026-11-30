import assert from 'node:assert/strict'
import { createServer, type Server } from 'node:http'
import { after, describe, it } from 'node:test'

import { createRouter } from '../src/host/http/router.ts'

interface Running {
  readonly server: Server
  readonly url: string
}

const running: Server[] = []

after(async () => {
  await Promise.all(running.map(server => new Promise<void>(resolve => server.close(() => resolve()))))
})

async function listen(handler: ReturnType<typeof createRouter>): Promise<Running> {
  const server = createServer((req, res) => { void handler(req, res) })
  running.push(server)
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => resolve())
  })
  const address = server.address()
  if (address === null || typeof address === 'string') throw new Error('server has no TCP address')
  return { server, url: `http://127.0.0.1:${String(address.port)}` }
}

const route = {
  method: 'GET' as const,
  path: '/ping',
  handler: () => ({ pong: true }),
}

describe('castboard HTTP router ↔ DSH connection auth', () => {
  it('401 from requestRejection closes the request before the handler', async () => {
    let calls = 0
    const { url } = await listen(createRouter({
      routes: [{ ...route, handler: () => { calls += 1; return { pong: true } } }],
      isWritable: () => true,
      ownerHint: () => 'test',
      connection: { requestRejection: () => 401 },
    }))
    const response = await fetch(`${url}/ping`)
    assert.equal(response.status, 401)
    assert.equal(calls, 0)
  })

  it('403 from requestRejection is preserved', async () => {
    const { url } = await listen(createRouter({
      routes: [route],
      isWritable: () => true,
      ownerHint: () => 'test',
      connection: { requestRejection: () => 403 },
    }))
    assert.equal((await fetch(`${url}/ping`)).status, 403)
  })

  it('authenticated GET keeps the {ok,value} envelope', async () => {
    const { url } = await listen(createRouter({
      routes: [route],
      isWritable: () => true,
      ownerHint: () => 'test',
      connection: { requestRejection: () => undefined },
    }))
    const response = await fetch(`${url}/ping`)
    assert.equal(response.status, 200)
    assert.deepEqual(await response.json(), { ok: true, value: { pong: true } })
  })

  it('non-owner writes are rejected after auth', async () => {
    const { url } = await listen(createRouter({
      routes: [{
        method: 'POST',
        path: '/write',
        handler: () => ({ written: true }),
      }],
      isWritable: () => false,
      ownerHint: () => 'another dsh web owns the storage lease',
      connection: { requestRejection: () => undefined },
    }))
    const response = await fetch(`${url}/write`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    })
    assert.equal(response.status, 403)
    assert.deepEqual(await response.json(), {
      ok: false,
      error: { code: 'forbidden', message: 'read-only: another dsh web owns the storage lease' },
    })
  })
})
