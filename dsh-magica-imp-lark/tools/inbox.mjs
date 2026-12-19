/**
 * Read new messages from research/inbox.jsonl (read first, commit later, so nothing is lost before processing).
 *
 * Usage:
 *   node tools/inbox.mjs            read entries since the last commit and write research/pending.json
 *   node tools/inbox.mjs --commit   advance the cursor after processing (delete pending.json)
 *   node tools/inbox.mjs --all      read from the start, writing no pending file and not advancing the cursor
 */
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

const here = import.meta.dirname
const inbox = join(here, '..', 'research', 'inbox.jsonl')
const cursorPath = join(here, '..', 'research', 'inbox.cursor.json')
const pendingPath = join(here, '..', 'research', 'pending.json')

const args = process.argv.slice(2)
const commit = args.includes('--commit')
const all = args.includes('--all')

if (commit) {
  if (!existsSync(pendingPath)) {
    console.log('没有待提交的条目')
    process.exit(0)
  }
  const pending = JSON.parse(readFileSync(pendingPath, 'utf8'))
  writeFileSync(cursorPath, JSON.stringify({ offset: pending.offset, updatedAt: new Date().toISOString() }, null, 2), 'utf8')
  rmSync(pendingPath, { force: true })
  console.log(`已提交 ${String(pending.items?.length ?? 0)} 条，游标推进到 ${String(pending.offset)}`)
  process.exit(0)
}

if (!existsSync(inbox)) {
  console.log('[]')
  process.exit(0)
}

const content = readFileSync(inbox, 'utf8')
const cursor = (() => {
  try {
    return JSON.parse(readFileSync(cursorPath, 'utf8'))
  } catch {
    return { offset: 0 }
  }
})()

const start = all ? 0 : cursor.offset
const items = content
  .slice(start)
  .split('\n')
  .filter(line => line.trim() !== '')
  .flatMap(line => {
    try {
      return [JSON.parse(line)]
    } catch {
      return []
    }
  })

if (!all) {
  writeFileSync(pendingPath, JSON.stringify({
    offset: content.length,
    createdAt: new Date().toISOString(),
    items,
  }, null, 2), 'utf8')
}

for (const item of items) {
  const files = (item.attachments ?? []).map(attachment => attachment.localPath ?? attachment.imageKey ?? attachment.fileKey).join(',')
  console.log(`[${item.ts}] ${item.kind} ${item.messageType ?? ''} ${item.text ?? ''}${files === '' ? '' : ` files=${files}`}`.trim())
}
console.log(`\ncount=${String(items.length)}${all ? '' : ' (pending, 处理完执行 --commit)'}`)
console.log(JSON.stringify(items, null, 2))
