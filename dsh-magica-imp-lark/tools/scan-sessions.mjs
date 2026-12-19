/**
 * Dev check: find a piece of text in session logs from the last 10 minutes (default `imp_lark_persona`).
 *
 * Session logs are zstd-compressed `session.v4.jsonl.zstd`; this decompresses and searches by substring to verify
 * "whether the first turn's named context actually contains imp's persona/protocol".
 *
 * Usage: node tools/scan-sessions.mjs [needle] [minutes]
 */
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { homedir } from 'node:os'
import { zstdDecompressSync } from 'node:zlib'

const needle = process.argv[2] ?? 'imp_lark_persona'
const minutes = Number(process.argv[3] ?? '10')
const root = join(homedir(), '.dsh', 'sessions')
const cutoff = Date.now() - minutes * 60_000

const rows = []
function walk(dir) {
  let entries
  try {
    entries = readdirSync(dir, { withFileTypes: true })
  } catch {
    return
  }
  for (const entry of entries) {
    const path = join(dir, entry.name)
    if (entry.isDirectory()) {
      walk(path)
      continue
    }
    if (!entry.name.endsWith('.zstd')) continue
    let mtime = 0
    try {
      mtime = statSync(path).mtimeMs
    } catch {
      continue
    }
    if (mtime < cutoff) continue
    try {
      const text = zstdDecompressSync(readFileSync(path)).toString('utf8')
      rows.push({
        path,
        hit: text.includes(needle),
        bytes: text.length,
        names: [...new Set(text.match(/imp_[a-z]+_(?:persona|protocol)/g) ?? [])].join(','),
      })
    } catch (error) {
      rows.push({ path, hit: false, bytes: 0, names: `unreadable: ${String(error).slice(0, 40)}` })
    }
  }
}

walk(root)
rows.sort((a, b) => b.bytes - a.bytes)
if (rows.length === 0) console.log(`no session log written in the last ${minutes}min`)
for (const row of rows) {
  console.log(`${row.hit ? 'HIT ' : '    '}${String(row.bytes).padStart(8)} ${row.names} ${row.path}`)
}
