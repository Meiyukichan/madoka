/**
 * Block waiting for new messages: exit and print new entries as soon as inbox.jsonl grows, otherwise wait until timeout.
 *
 * Usage: node tools/wait-inbox.mjs [seconds, default 240]
 * Exit code: 0 = new messages or timeout (tell from output), 1 = bad arguments
 */
import { existsSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

const here = import.meta.dirname
const inbox = join(here, '..', 'research', 'inbox.jsonl')
const pendingPath = join(here, '..', 'research', 'pending.json')
const timeoutSeconds = Number(process.argv[2] ?? 240)

const baseline = (() => {
  try {
    return readFileSync(inbox, 'utf8').length
  } catch {
    return 0
  }
})()

console.log(`[wait] 等待新消息（基线 ${String(baseline)} 字符，最长 ${String(timeoutSeconds)}s）…`)

const started = Date.now()
while (Date.now() - started < timeoutSeconds * 1000) {
  await new Promise(resolve => setTimeout(resolve, 2_000))
  if (!existsSync(inbox)) continue
  const content = readFileSync(inbox, 'utf8')
  if (content.length <= baseline) continue
  const lines = content.slice(baseline).split('\n').filter(line => line.trim() !== '')
  const items = lines.flatMap(line => {
    try {
      return [JSON.parse(line)]
    } catch {
      return []
    }
  })
  writeFileSync(pendingPath, JSON.stringify({ offset: content.length, createdAt: new Date().toISOString(), items }, null, 2), 'utf8')
  for (const item of items) {
    const files = (item.attachments ?? []).map(attachment => attachment.localPath ?? '').join(',')
    console.log(`[wait] ${item.ts} ${item.kind} ${item.messageType ?? ''} ${item.text ?? ''}${files === '' ? '' : ` files=${files}`}`)
  }
  console.log(`[wait] count=${String(items.length)} cursor=${String(content.length)}`)
  process.exit(0)
}

console.log('[wait] timeout')
