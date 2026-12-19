/**
 * Minimal local Lark event-gateway mock for the real Lark SDK WebSocket client.
 *
 * It implements just enough of the gateway protocol to let the real SDK `WSClient`
 * connect, receive `im.message.receive_v1` / `card.action.trigger` / chat-member
 * events, and send its ACK frame back:
 *   POST /callback/ws/endpoint  -> endpoint discovery (returns a ws:// URL)
 *   WS  /ws?device_id=<appId>   -> protobuf pbbp2 frames (method 0 control, 1 data)
 *   POST /inject               -> push one event over the live SDK WebSocket
 *   GET  /state                  -> connected clients + received ACKs
 *
 * This script deliberately has no production-code seam: the production WS path is
 * exercised unchanged; only the configured `wsDomain` points at this process.
 *
 * Usage: node tools/e2e/mock-lark-ws.mjs [--port 3999] [--host 127.0.0.1]
 */
import { createHash, randomUUID } from 'node:crypto'
import { createServer } from 'node:http'

const arg = (name, fallback) => {
  const i = process.argv.indexOf(`--${name}`)
  return i === -1 ? fallback : process.argv[i + 1]
}
const host = arg('host', '127.0.0.1')
const port = Number(arg('port', '3999'))
const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11'

// ── minimal protobuf pbbp2 framing ───────────────────────────────────────────
const varint = (value) => {
  const out = []
  let n = BigInt(value)
  while (n >= 0x80n) { out.push(Number((n & 0x7fn) | 0x80n)); n >>= 7n }
  out.push(Number(n))
  return Buffer.from(out)
}
const tag = (field, wire) => varint((field << 3) | wire)
const fieldVarint = (field, value) => Buffer.concat([tag(field, 0), varint(value)])
const fieldString = (field, value) => {
  const bytes = Buffer.from(String(value), 'utf8')
  return Buffer.concat([tag(field, 2), varint(bytes.length), bytes])
}
const fieldBytes = (field, value) => Buffer.concat([tag(field, 2), varint(value.length), value])

function encodeHeader(key, value) {
  return Buffer.concat([fieldString(1, key), fieldString(2, value)])
}
function encodePbbpFrame({ SeqID = 0, LogID = 0, service = 1, method = 1, headers = [], payload = Buffer.alloc(0) }) {
  const parts = [
    fieldVarint(1, SeqID),
    fieldVarint(2, LogID),
    fieldVarint(3, service),
    fieldVarint(4, method),
    ...headers.map(h => fieldBytes(5, encodeHeader(h.key, h.value))),
    fieldBytes(8, payload),
  ]
  return Buffer.concat(parts)
}
function decodePbbpFrame(buffer) {
  const frame = { SeqID: 0, LogID: 0, service: 0, method: 0, headers: [], payload: Buffer.alloc(0) }
  let i = 0
  const readVarint = () => {
    let result = 0n; let shift = 0n
    for (;;) {
      if (i >= buffer.length) throw new Error('truncated varint')
      const byte = buffer[i++]
      result |= BigInt(byte & 0x7f) << shift
      if ((byte & 0x80) === 0) return result
      shift += 7n
    }
  }
  const readBytes = () => {
    const length = Number(readVarint())
    if (i + length > buffer.length) throw new Error('truncated field')
    const bytes = buffer.subarray(i, i + length); i += length
    return bytes
  }
  while (i < buffer.length) {
    const key = Number(readVarint())
    const field = key >>> 3; const wire = key & 7
    if (wire === 0) {
      const value = Number(readVarint())
      if (field === 1) frame.SeqID = value
      else if (field === 2) frame.LogID = value
      else if (field === 3) frame.service = value
      else if (field === 4) frame.method = value
    } else if (wire === 2) {
      const bytes = readBytes()
      if (field === 5) {
        let j = 0
        const header = { key: '', value: '' }
        while (j < bytes.length) {
          let key2 = 0n; let shift = 0n
          for (;;) { const b = bytes[j++]; key2 |= BigInt(b & 0x7f) << shift; if ((b & 0x80) === 0) break; shift += 7n }
          const f = Number(key2 >> 3n); const w = Number(key2 & 7n)
          if (w !== 2) throw new Error('unsupported header wire type')
          let len = 0n; shift = 0n
          for (;;) { const b = bytes[j++]; len |= BigInt(b & 0x7f) << shift; if ((b & 0x80) === 0) break; shift += 7n }
          const value = bytes.subarray(j, j + Number(len)).toString('utf8'); j += Number(len)
          if (f === 1) header.key = value; else if (f === 2) header.value = value
        }
        frame.headers.push(header)
      } else if (field === 8) frame.payload = Buffer.from(bytes)
    } else {
      throw new Error(`unsupported frame wire type ${wire}`)
    }
  }
  return frame
}

// ── minimal RFC6455 server side (masked client frames, unmasked server frames) ─
function encodeWsFrame(opcode, payload) {
  const len = payload.length
  let header
  if (len < 126) header = Buffer.from([0x80 | opcode, len])
  else if (len < 65536) { header = Buffer.alloc(4); header[0] = 0x80 | opcode; header[1] = 126; header.writeUInt16BE(len, 2) }
  else { header = Buffer.alloc(10); header[0] = 0x80 | opcode; header[1] = 127; header.writeBigUInt64BE(BigInt(len), 2) }
  return Buffer.concat([header, payload])
}
function parseWsFrames(buffer) {
  const frames = []
  let i = 0
  while (i + 2 <= buffer.length) {
    const first = buffer[i]; const second = buffer[i + 1]
    const opcode = first & 0x0f; const masked = (second & 0x80) !== 0
    let len = second & 0x7f; let offset = i + 2
    if (len === 126) { if (offset + 2 > buffer.length) break; len = buffer.readUInt16BE(offset); offset += 2 }
    else if (len === 127) { if (offset + 8 > buffer.length) break; len = Number(buffer.readBigUInt64BE(offset)); offset += 8 }
    const maskLen = masked ? 4 : 0
    if (offset + maskLen + len > buffer.length) break
    const mask = masked ? buffer.subarray(offset, offset + 4) : undefined
    offset += maskLen
    const payload = Buffer.from(buffer.subarray(offset, offset + len))
    if (masked) for (let k = 0; k < payload.length; k++) payload[k] ^= mask[k % 4]
    frames.push({ opcode, payload })
    i = offset + len
  }
  return { frames, rest: buffer.subarray(i) }
}

const clients = new Map() // id -> { socket, appId, connectedAt }
const acks = []
const server = createServer((req, res) => {
  const url = new URL(req.url ?? '/', `http://${host}:${port}`)
  if (req.method === 'POST' && url.pathname === '/callback/ws/endpoint') {
    let raw = ''
    req.on('data', chunk => { raw += chunk })
    req.on('end', () => {
      let appId = ''
      try { appId = String(JSON.parse(raw).AppID ?? '') } catch {}
      res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' })
      res.end(JSON.stringify({
        code: 0,
        msg: 'ok',
        data: {
          URL: `ws://${host}:${port}/ws?device_id=${encodeURIComponent(appId || 'unknown')}&service_id=1`,
          ClientConfig: { PingInterval: 30, ReconnectCount: -1, ReconnectInterval: 5, ReconnectNonce: 5 },
        },
      }))
    })
    return
  }
  if (req.method === 'POST' && url.pathname === '/inject') {
    let raw = ''
    req.on('data', chunk => { raw += chunk })
    req.on('end', () => {
      try {
        const body = JSON.parse(raw || '{}')
        const appId = typeof body.appId === 'string' ? body.appId : undefined
        const eventType = typeof body.eventType === 'string' ? body.eventType : 'im.message.receive_v1'
        const event = body.event
        if (event === null || typeof event !== 'object') {
          res.writeHead(400, { 'content-type': 'application/json' })
          res.end(JSON.stringify({ ok: false, error: 'event-required' }))
          return
        }
        const envelope = body.raw ?? {
          schema: '2.0',
          header: {
            event_id: `mock-${randomUUID()}`,
            event_type: eventType,
            create_time: String(Date.now()),
            token: 'mock',
            app_id: appId ?? 'mock',
            tenant_key: 'mock',
          },
          event,
        }
        const targets = [...clients.values()].filter(client => appId === undefined || client.appId === appId)
        if (targets.length === 0) {
          res.writeHead(404, { 'content-type': 'application/json' })
          res.end(JSON.stringify({ ok: false, error: 'no-connected-client', appId: appId ?? null, clients: [...clients.values()].map(c => c.appId) }))
          return
        }
        const messageId = `mock-${randomUUID()}`
        const frame = encodePbbpFrame({
          SeqID: 1, LogID: 1, service: 1, method: 1,
          headers: [
            { key: 'type', value: 'event' },
            { key: 'message_id', value: messageId },
            { key: 'sum', value: '1' },
            { key: 'seq', value: '0' },
            { key: 'trace_id', value: `trace-${randomUUID()}` },
          ],
          payload: Buffer.from(JSON.stringify(envelope), 'utf8'),
        })
        const wsFrame = encodeWsFrame(0x2, frame)
        for (const client of targets) client.socket.write(wsFrame)
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ ok: true, sent: targets.length, appIds: targets.map(t => t.appId), messageId, eventType }))
      } catch (error) {
        res.writeHead(500, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ ok: false, error: error instanceof Error ? error.message : String(error) }))
      }
    })
    return
  }
  if (req.method === 'GET' && url.pathname === '/state') {
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({
      ok: true,
      host, port,
      clients: [...clients.values()].map(c => ({ appId: c.appId, connectedAt: c.connectedAt })),
      acks: acks.slice(-50),
    }))
    return
  }
  res.writeHead(404, { 'content-type': 'application/json' })
  res.end(JSON.stringify({ ok: false, error: 'not-found' }))
})

server.on('upgrade', (req, socket) => {
  const url = new URL(req.url ?? '/', `http://${host}:${port}`)
  if (url.pathname !== '/ws') { socket.destroy(); return }
  const key = req.headers['sec-websocket-key']
  if (typeof key !== 'string') { socket.destroy(); return }
  const accept = createHash('sha1').update(`${key}${WS_GUID}`).digest('base64')
  socket.write([
    'HTTP/1.1 101 Switching Protocols',
    'Upgrade: websocket',
    'Connection: Upgrade',
    `Sec-WebSocket-Accept: ${accept}`,
    '', '',
  ].join('\r\n'))
  const appId = url.searchParams.get('device_id') ?? 'unknown'
  const id = randomUUID()
  const client = { socket, appId, connectedAt: new Date().toISOString() }
  clients.set(id, client)
  console.log(`[mock-ws] connected id=${id} appId=${appId} total=${clients.size}`)
  let pending = Buffer.alloc(0)
  socket.on('data', chunk => {
    pending = Buffer.concat([pending, chunk])
    const { frames, rest } = parseWsFrames(pending)
    pending = rest
    for (const wsFrame of frames) {
      if (wsFrame.opcode === 0x8) { socket.end(); continue }
      if (wsFrame.opcode === 0x9) { socket.write(encodeWsFrame(0xA, wsFrame.payload)); continue }
      if (wsFrame.opcode !== 0x2 && wsFrame.opcode !== 0x1) continue
      try {
        const frame = decodePbbpFrame(wsFrame.payload)
        const headers = Object.fromEntries(frame.headers.map(h => [h.key, h.value]))
        if (frame.method === 0 && headers.type === 'ping') {
          const pong = encodePbbpFrame({
            SeqID: frame.SeqID, LogID: frame.LogID, service: frame.service, method: 0,
            headers: [{ key: 'type', value: 'pong' }],
            payload: Buffer.from(JSON.stringify({ PingInterval: 30, ReconnectCount: -1, ReconnectInterval: 5, ReconnectNonce: 5 }), 'utf8'),
          })
          socket.write(encodeWsFrame(0x2, pong))
        }
        if (frame.method === 1) {
          let payload
          try { payload = JSON.parse(frame.payload.toString('utf8')) } catch { payload = frame.payload.toString('base64') }
          acks.push({
            at: new Date().toISOString(),
            appId,
            messageId: headers.message_id,
            type: headers.type,
            code: payload?.code,
            payload,
          })
          if (acks.length > 200) acks.shift()
        }
      } catch (error) {
        console.warn('[mock-ws] frame decode failed', error instanceof Error ? error.message : String(error))
      }
    }
  })
  const cleanup = () => {
    if (clients.delete(id)) console.log(`[mock-ws] closed id=${id} appId=${appId} total=${clients.size}`)
  }
  socket.on('close', cleanup)
  socket.on('error', cleanup)
})

server.listen(port, host, () => {
  console.log(`[mock-ws] listening http://${host}:${port} (endpoint /callback/ws/endpoint, inject /inject, state /state)`)
})
