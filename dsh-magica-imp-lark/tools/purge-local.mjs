/**
 * Clean castboard's local projection: delete cards / links / comment files for issues "no longer present in the database".
 *
 * Usage: node tools/purge-local.mjs [--dry]
 *
 * The source of truth is teamwork's SQLite (`dsh_teamwork_issue`), so run `purge-db.mjs` first
 * and then this; reversing the order would also delete issues that are still alive.
 *
 * **Stop dsh web first**: while castboard is running, its stale in-memory state writes the files back.
 */
import { DatabaseSync } from 'node:sqlite'
import { existsSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { homedir } from 'node:os'

const dry = process.argv.includes('--dry')
const dbFile = join(homedir(), '.dsh', 'storages', 'teamwork', 'teamwork.db')
const root = join(homedir(), '.dsh', 'storages', 'castboard')

const db = new DatabaseSync(dbFile, { readOnly: true })
const alive = new Set(db.prepare('select issue_id as id from dsh_teamwork_issue').all().map(row => row.id))
db.close()
console.log(`alive issues in db: ${alive.size}`)

const readJson = file => {
  try {
    return JSON.parse(readFileSync(file, 'utf8'))
  } catch {
    return undefined
  }
}
const writeJson = (file, value) => {
  const tmp = `${file}.tmp`
  writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, 'utf8')
  renameSync(tmp, file)
}

// 1) Task cards: drop whole cards whose issueId no longer exists
const taskFile = join(root, 'castboard-task.json')
const tasks = readJson(taskFile)
if (tasks !== undefined) {
  const before = (tasks.tasks ?? []).length
  const kept = (tasks.tasks ?? []).filter(task => task.issueId === undefined || alive.has(String(task.issueId)))
  console.log(`tasks: ${before} → ${kept.length} (${before - kept.length} dropped)`)
  if (!dry && kept.length !== before) {
    tasks.tasks = kept
    tasks.revision = Number(tasks.revision ?? 0) + 1
    writeJson(taskFile, tasks)
  }
}

// 2) Link table: the key is the issueId
const linkFile = join(root, 'castboard-link.json')
const links = readJson(linkFile)
if (links !== undefined) {
  const rows = links.links ?? {}
  const keys = Object.keys(rows)
  const kept = Object.fromEntries(keys.filter(key => alive.has(key)).map(key => [key, rows[key]]))
  console.log(`links: ${keys.length} → ${Object.keys(kept).length}`)
  if (!dry && Object.keys(kept).length !== keys.length) {
    links.links = kept
    links.revision = Number(links.revision ?? 0) + 1
    writeJson(linkFile, links)
  }
}

// 3) Comment files: the filename is the anchorId (issueId)
const commentsDir = join(root, 'comments')
if (existsSync(commentsDir)) {
  const files = readdirSync(commentsDir).filter(name => name.endsWith('.jsonl'))
  const doomed = files.filter(name => !alive.has(name.replace(/\.jsonl$/, '')))
  console.log(`comment files: ${files.length} → ${files.length - doomed.length} (${doomed.length} dropped)`)
  if (!dry) for (const name of doomed) rmSync(join(commentsDir, name), { force: true })
}

// 4) Cursors: keep the fetch cursor (it is a global sequence number); clear rows in the publish cursor that point at deleted issues
const publishFile = join(root, 'comment-publish-cursor.json')
const publish = readJson(publishFile)
if (publish !== undefined) {
  const rows = publish.comments ?? publish.cursors ?? publish
  if (rows !== null && typeof rows === 'object') {
    const keys = Object.keys(rows)
    const kept = Object.fromEntries(keys.filter(key => alive.has(key)).map(key => [key, rows[key]]))
    const dropped = keys.length - Object.keys(kept).length
    console.log(`publish cursor rows: ${keys.length} → ${Object.keys(kept).length} (${dropped} dropped)`)
    if (!dry && dropped > 0) {
      if (publish.comments !== undefined) publish.comments = kept
      else if (publish.cursors !== undefined) publish.cursors = kept
      writeJson(publishFile, publish)
    }
  }
}

console.log(dry ? 'dry run only' : 'local projection cleaned')
