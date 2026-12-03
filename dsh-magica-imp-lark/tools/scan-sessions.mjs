/**
 * Dev 检查：在最近 10 分钟的会话日志里找某段文本（默认 `imp_lark_persona`）。
 *
 * 会话日志是 zstd 压缩的 `session.v4.jsonl.zstd`；这里解压后按子串搜，用来验证
 * 「首轮的具名上下文里到底有没有 imp 的 persona/protocol」。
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
