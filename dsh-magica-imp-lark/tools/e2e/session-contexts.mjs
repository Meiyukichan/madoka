/**
 * Decode DSH v4 session JSONL (concatenated zstd frames) and print the imp-* context
 * injection events, newest session first.
 *
 * Usage:
 *   node tools/e2e/session-contexts.mjs --app <impAppId> [--full] [--json]
 *   node tools/e2e/session-contexts.mjs --file <session.v4.jsonl.zstd> [--full] [--json]
 */
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { zstdDecompressSync } from 'node:zlib'

const arg = name => {
  const i = process.argv.indexOf(`--${name}`)
  return i === -1 ? undefined : process.argv[i + 1]
}
const appId = arg('app')
const file = arg('file')
const full = process.argv.includes('--full')
const asJson = process.argv.includes('--json')
if (appId === undefined && file === undefined) {
  console.error('usage: --app <impAppId> or --file <session.v4.jsonl.zstd> [--full] [--json]')
  process.exit(2)
}

const ZSTD_MAGIC = 0xFD2FB528
function scanZstdFrames(buffer) {
  const frames = []
  let offset = 0
  while (offset < buffer.length) {
    const start = offset
    if (buffer.length - offset < 4 || buffer.readUInt32LE(offset) !== ZSTD_MAGIC) throw new Error(`bad zstd magic at ${offset}`)
    offset += 4
    const descriptor = buffer.readUInt8(offset)
    offset += 1
    const contentSizeFlag = descriptor >>> 6
    const singleSegment = (descriptor & 32) !== 0
    const checksum = (descriptor & 4) !== 0
    const dictionaryFlag = descriptor & 3
    const dictionaryBytes = dictionaryFlag === 3 ? 4 : dictionaryFlag
    const contentSizeBytes = contentSizeFlag === 0 ? (singleSegment ? 1 : 0) : 1 << contentSizeFlag
    offset += (singleSegment ? 0 : 1) + dictionaryBytes + contentSizeBytes
    for (;;) {
      const blockHeader = buffer.readUIntLE(offset, 3)
      offset += 3
      const lastBlock = (blockHeader & 1) !== 0
      const blockType = (blockHeader >>> 1) & 3
      const blockSize = blockHeader >>> 3
      if (blockType === 3) throw new Error('reserved zstd block type')
      offset += blockType === 1 ? 1 : blockSize
      if (lastBlock) break
    }
    if (checksum) offset += 4
    frames.push({ start, end: offset })
  }
  return frames
}

function decodeSession(path) {
  const bytes = readFileSync(path)
  let text = ''
  for (const frame of scanZstdFrames(bytes)) {
    text += zstdDecompressSync(bytes.subarray(frame.start, frame.end)).toString('utf8')
  }
  const events = []
  for (const line of text.split(/\r?\n/).filter(Boolean)) {
    try { events.push(JSON.parse(line)) } catch {}
  }
  const header = events.find(event => event.type === 'session')
  const contexts = events
    .filter(event => event.type === 'user/message' && String(event.data?.source?.kind ?? '').startsWith('imp-'))
    .map(event => ({
      seq: event.seq,
      time: event.time,
      kind: event.data.source.kind,
      form: event.data.source.form,
      text: event.data.content?.[0]?.text ?? event.data.message?.content?.[0]?.text ?? '',
      sectionName: event.data.source.sections?.[0]?.name,
    }))
  return { path, cwd: header?.cwd, events: events.length, contexts }
}

function latestSessionForApp(id) {
  const root = join(homedir(), '.dsh', 'sessions')
  const prefix = `--C-Users-snowYuki-.dsh-storages-imp-partner-${id}--`
  const dir = join(root, prefix)
  if (!existsSync(dir)) return undefined
  const candidates = []
  for (const name of readdirSync(dir)) {
    const path = join(dir, name, 'session.v4.jsonl.zstd')
    if (!existsSync(path)) continue
    try {
      const stat = statSync(path)
      candidates.push({ path, mtime: stat.mtimeMs })
    } catch {}
  }
  candidates.sort((a, b) => b.mtime - a.mtime)
  return candidates[0]?.path
}

const target = file ?? latestSessionForApp(appId)
if (target === undefined) {
  console.error(`no session found for ${appId}`)
  process.exit(1)
}
const result = decodeSession(target)
if (asJson) {
  console.log(JSON.stringify(result, null, 2))
  process.exit(0)
}
console.log(`session: ${result.path}`)
console.log(`cwd: ${result.cwd}`)
console.log(`events=${result.events} impContexts=${result.contexts.length}`)
for (const context of result.contexts) {
  const text = context.text
  const summary = full ? text : `${text.slice(0, 160).replace(/\n/g, '\\n')}${text.length > 160 ? '…' : ''}`
  console.log(`- seq=${context.seq} kind=${context.kind} form=${context.form} section=${context.sectionName} chars=${text.length}${text.includes('<character>\n') ? ' character=multiline' : ''}`)
  console.log(`  ${summary}`)
}
