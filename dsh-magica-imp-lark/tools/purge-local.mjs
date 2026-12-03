/**
 * 清 castboard 的本地投影：把「数据库里已经不存在的 issue」对应的卡片 / 链接 / 评论文件删掉。
 *
 * 用法：node tools/purge-local.mjs [--dry]
 *
 * 判定来源是 teamwork 的 SQLite（`dsh_teamwork_issue`），所以先跑 `purge-db.mjs`
 * 再跑这个，顺序反了会把还活着的也删掉。
 *
 * 需要**先停 dsh web**：castboard 正在跑时，它内存里的旧状态会把文件写回去。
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

// 1) 任务卡：issueId 已不存在的整张删掉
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

// 2) 链接表：键就是 issueId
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

// 3) 评论文件：文件名是 anchorId（issueId）
const commentsDir = join(root, 'comments')
if (existsSync(commentsDir)) {
  const files = readdirSync(commentsDir).filter(name => name.endsWith('.jsonl'))
  const doomed = files.filter(name => !alive.has(name.replace(/\.jsonl$/, '')))
  console.log(`comment files: ${files.length} → ${files.length - doomed.length} (${doomed.length} dropped)`)
  if (!dry) for (const name of doomed) rmSync(join(commentsDir, name), { force: true })
}

// 4) 游标：拉取游标保留（它是全局序号），发布游标里指向已删 issue 的行清掉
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
