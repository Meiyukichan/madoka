/**
 * 把 `imp-tracks.json` 里每个频道的 issue 绑定清掉，让下一条消息重新建单。
 *
 * 用法：node tools/reset-tracks.mjs [--app <impAppId>] [--keep-dedupe] [--dry]
 *
 * - 保留 `trackId` / `label`（频道本身不动，聊天映射不变）；
 * - 默认连去重游标一起清（`lastMsgId` / `lastMsgAt` / `recentMsgIds`），
 *   这样同一会话里"再发一次上次那句话"也能重新进评论；
 * - 原子写：先写 `.tmp` 再 rename。
 */
import { readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { homedir } from 'node:os'

function argOf(name) {
  const index = process.argv.indexOf(`--${name}`)
  return index === -1 ? undefined : process.argv[index + 1]
}

const file = argOf('file') ?? join(homedir(), '.dsh', 'storages', 'imp', 'imp-tracks.json')
const onlyApp = argOf('app')
const keepDedupe = process.argv.includes('--keep-dedupe')
const dry = process.argv.includes('--dry')

const raw = readFileSync(file, 'utf8')
const parsed = JSON.parse(raw)
const apps = parsed.tracks ?? parsed.apps ?? {}
let cleared = 0
let tracks = 0

for (const [appId, tracksOfApp] of Object.entries(apps)) {
  if (onlyApp !== undefined && appId !== onlyApp) continue
  for (const [trackId, track] of Object.entries(tracksOfApp ?? {})) {
    tracks += 1
    const before = track.issueId ?? '-'
    if (dry) {
      console.log(`[dry] ${appId.slice(0, 8)}/${trackId.slice(0, 8)} "${track.label}" issue=${before}`)
      continue
    }
    delete track.issueId
    track.previousIssueIds = []
    if (!keepDedupe) {
      delete track.lastMsgId
      delete track.lastMsgAt
      delete track.lastTurnAt
      track.recentMsgIds = []
    }
    cleared += 1
    console.log(`✓ ${appId.slice(0, 8)}/${trackId.slice(0, 8)} "${track.label}" issue=${before} → (none)`)
  }
}

if (!dry) {
  const tmp = `${file}.tmp`
  writeFileSync(tmp, `${JSON.stringify(parsed, null, 2)}\n`, 'utf8')
  renameSync(tmp, file)
}

console.log(`tracks=${tracks} cleared=${cleared} file=${file}`)
