/**
 * 把 castboard 里**所有非终态任务**一次性收口成 `canceled`，止住「失败→退回待办→再起会话」的刷屏。
 *
 * 用法（**先停掉 dsh web**，否则它内存里的旧状态会覆盖文件）：
 *   node tools/reset-board.mjs [--status canceled] [--dry]
 *
 * 只改 `castboard-task.json` 的 `tasks[].status`，不动 issue / link / 评论；
 * 写盘同样是「先写 .tmp 再 rename」。
 */
import { readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { homedir } from 'node:os'

function argOf(name) {
  const index = process.argv.indexOf(`--${name}`)
  return index === -1 ? undefined : process.argv[index + 1]
}

const file = argOf('file') ?? join(homedir(), '.dsh', 'storages', 'castboard', 'castboard-task.json')
const status = argOf('status') ?? 'canceled'
const dry = process.argv.includes('--dry')
const terminal = new Set(['done', 'canceled', 'archived', 'abandoned'])
// 默认只收口 **IM 助手测试频道**的任务：共享库里还有别人的真实任务，绝不能一把全取消。
const prefixes = (argOf('title') ?? '测1 - ,DSH 助手 - ').split(',').map(item => item.trim()).filter(Boolean)
const all = process.argv.includes('--all')

const parsed = JSON.parse(readFileSync(file, 'utf8'))
const tasks = parsed.tasks ?? []
const targets = tasks.filter(task => {
  if (terminal.has(String(task.status))) return false
  if (all) return true
  const title = String(task.title ?? '')
  return prefixes.some(prefix => title.startsWith(prefix))
})

console.log(`tasks=${tasks.length} targets=${targets.length} → ${status} dry=${dry}`)
for (const task of targets) {
  console.log(`  ${dry ? '[dry]' : '✓'} ${String(task.id ?? task.taskId).slice(0, 16)} ${task.status}  ${String(task.title ?? '').slice(0, 34)}`)
  if (!dry) {
    task.status = status
    task.updatedAt = Date.now()
    task.updatedBy = { kind: 'system' }
    delete task.claimedBy
    delete task.claimedAt
  }
}

if (!dry && targets.length > 0) {
  parsed.revision = Number(parsed.revision ?? 0) + 1
  const tmp = `${file}.tmp`
  writeFileSync(tmp, `${JSON.stringify(parsed)}\n`, 'utf8')
  renameSync(tmp, file)
}
console.log(dry ? 'dry run only' : `written ${file}`)
