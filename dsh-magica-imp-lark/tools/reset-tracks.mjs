/**
 * Clear each channel's issue binding in `imp-tracks.json` so the next message creates a new issue.
 *
 * Usage: node tools/reset-tracks.mjs [--app <impAppId>] [--keep-dedupe] [--dry]
 *
 * - Keep `trackId` / `label` (the channel itself and the chat mapping stay unchanged);
 * - By default also clear dedupe cursors (`lastMsgId` / `lastMsgAt` / `recentMsgIds`),
 *   so "send the last message again" in the same chat can re-enter comments;
 * - Atomic write: write `.tmp` then rename.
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
