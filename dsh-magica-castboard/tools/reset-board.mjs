/**
 * Closes **all non-terminal tasks** in castboard at once by setting them to `canceled`,
 * stopping the spam of "fail -> back to todo -> start another session".
 *
 * Usage (**stop dsh web first**, otherwise its in-memory state will overwrite the file):
 *   node tools/reset-board.mjs [--status canceled] [--dry]
 *
 * Only changes `tasks[].status` in `castboard-task.json`; leaves issues / links / comments alone.
 * Writes still follow "write .tmp first, then rename".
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
// By default only closes tasks in the **IM assistant test channel**: the shared library still
// holds other people's real tasks, so never cancel everything blindly.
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
