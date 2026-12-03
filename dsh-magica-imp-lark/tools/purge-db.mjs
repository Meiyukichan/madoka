/**
 * 直接清 teamwork 的 SQLite 库：删掉 `id > 阈值` 的 issue 及其评论 / 附件。
 *
 * 用法：
 *   node tools/purge-db.mjs [--max-id 183] [--dry] [--file <path>]
 *
 * 注意：
 * - 先**停掉 dsh web**（teamwork 服务还开着的话，写入和 WAL 会互相干扰）；
 * - 脚本先备份一份 `.bak-<ts>` 再动手；
 * - 只删 issue 主子表，不动账号 / 项目 / 设备 / 来源字典。
 */
import { DatabaseSync } from 'node:sqlite'
import { copyFileSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import { homedir } from 'node:os'

function argOf(name) {
  const index = process.argv.indexOf(`--${name}`)
  return index === -1 ? undefined : process.argv[index + 1]
}

const file = argOf('file') ?? join(homedir(), '.dsh', 'storages', 'teamwork', 'teamwork.db')
const maxId = Number(argOf('max-id') ?? '183')
const dry = process.argv.includes('--dry')
if (!existsSync(file)) {
  console.error(`missing db: ${file}`)
  process.exit(2)
}

const db = new DatabaseSync(file)
const doomed = db.prepare('select id, issue_id, title from dsh_teamwork_issue where id > ? order by id').all(maxId)
console.log(`db=${file}`)
console.log(`issues with id > ${maxId}: ${doomed.length}`)
console.log(`  first: ${doomed[0]?.id ?? '-'} ${doomed[0]?.title ?? ''}`)
console.log(`  last:  ${String(doomed.at(-1)?.id ?? '-')} ${doomed.at(-1)?.title ?? ''}`)

if (dry) {
  db.close()
  console.log('dry run only')
  process.exit(0)
}
if (doomed.length === 0) {
  db.close()
  console.log('nothing to delete')
  process.exit(0)
}

const backup = `${file}.bak-${Date.now()}`
copyFileSync(file, backup)
console.log(`backup=${backup}`)

const issueIds = doomed.map(row => row.issue_id)
const placeholders = issueIds.map(() => '?').join(',')
const deleted = {}

const run = (label, sql, params) => {
  try {
    deleted[label] = Number(db.prepare(sql).run(...params).changes)
  } catch (error) {
    deleted[label] = `skip: ${String(error).slice(0, 60)}`
  }
}

db.exec('begin')
run('comments', `delete from dsh_teamwork_issue_comment where issue_id in (${placeholders})`, issueIds)
run('attachments_by_issue', `delete from dsh_teamwork_issue_attachment where target_type = 'issue' and target_id in (${placeholders})`, issueIds)
run('issues', 'delete from dsh_teamwork_issue where id > ?', [maxId])
db.exec('commit')

console.log('deleted:', JSON.stringify(deleted))
const left = db.prepare('select count(*) as n from dsh_teamwork_issue').get().n
console.log(`issues left: ${left}`)
db.close()
