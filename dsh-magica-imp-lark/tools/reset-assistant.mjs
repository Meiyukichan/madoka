/**
 * Reset an assistant to a "just created" clean state (keeping its appId / Feishu app mapping).
 *
 * Usage: node tools/reset-assistant.mjs <impAppId> [--dry]
 *
 * It does the following:
 * 1. Clear the assistant library directory and re-scaffold it (persona / skills / memory back to initial state);
 * 2. Delete all of its channels (tracks);
 * 3. Delete the lark-side chat → track mapping (rebound on the next message);
 * 4. Delete its workspace DSH session directories (`~/.dsh/sessions/--…imp-partner-<appId>--/`).
 *
 * Touches no Feishu-side configuration (appId / secret / bot identity are all kept).
 */
import {
  existsSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { join } from 'node:path'
import { homedir } from 'node:os'

const impLib = 'file:///D:/project-code/llm/madoka/dsh-magica-imp/lib/index.js'
const appId = process.argv[2]
const dry = process.argv.includes('--dry')
if (appId === undefined) {
  console.error('usage: node tools/reset-assistant.mjs <impAppId> [--dry]')
  process.exit(2)
}

const imp = await import(impLib)
const root = join(homedir(), '.dsh', 'storages', 'imp')
const templates = new imp.TemplateRegistry({ root })
const apps = new imp.AppRegistry({ root, templates })
apps.ready()
const app = apps.get(appId)
if (app === undefined) {
  console.error(`unknown app ${appId}`)
  process.exit(2)
}
const dir = app.libraryDir
console.log(`app=${appId} name=${app.name} dry=${dry}`)
console.log(`library=${dir}`)

// 1) Channels
const trackFile = join(root, 'imp-tracks.json')
if (existsSync(trackFile)) {
  const parsed = JSON.parse(readFileSync(trackFile, 'utf8'))
  const count = Object.keys(parsed.tracks?.[appId] ?? {}).length
  console.log(`tracks of this app: ${count}`)
  if (!dry && count > 0) {
    const tracks = new imp.TrackRegistry({ root, log: () => undefined })
    tracks.removeApp(appId)
    console.log('tracks cleared')
  }
}

// 2) Library directory
if (existsSync(dir)) {
  const entries = readdirSync(dir)
  console.log(`library entries to wipe: ${entries.length}`)
  if (!dry) {
    for (const name of entries) rmSync(join(dir, name), { recursive: true, force: true })
    const copied = apps.reinitialize(appId)
    console.log(`scaffold restored: ${copied.join(', ') || '(already present)'}`)
  }
}

// 3) lark-side chat → track mapping
const larkSessions = join(homedir(), '.dsh', 'storages', 'lark', 'lark-sessions.json')
if (existsSync(larkSessions)) {
  const parsed = JSON.parse(readFileSync(larkSessions, 'utf8'))
  const rows = parsed.chats ?? parsed.sessions ?? parsed
  const keys = Object.keys(rows).filter(key => {
    const row = rows[key]
    // Bindings of this assistant, plus fake chat sessions from earlier tests (`oc_devtest_*`, which do not exist in Feishu at all).
    return row?.impAppId === appId || String(row?.chatId ?? '').startsWith('oc_devtest_')
  })
  console.log(`lark sessions to drop: ${keys.length}`)
  if (!dry && keys.length > 0) {
    for (const key of keys) delete rows[key]
    const tmp = `${larkSessions}.tmp`
    writeFileSync(tmp, `${JSON.stringify(parsed, null, 2)}\n`, 'utf8')
    renameSync(tmp, larkSessions)
    console.log('lark sessions cleared')
  }
}

// 4) DSH session directories
const sessionsRoot = join(homedir(), '.dsh', 'sessions')
const candidates = existsSync(sessionsRoot)
  ? readdirSync(sessionsRoot).filter(name => name.toLowerCase().includes(`imp-partner-${appId.toLowerCase()}`))
  : []
for (const name of candidates) {
  const path = join(sessionsRoot, name)
  const count = existsSync(path) ? readdirSync(path).length : 0
  console.log(`${dry ? '[dry] ' : ''}remove sessions dir ${name} (${count} sessions)`)
  if (!dry) rmSync(path, { recursive: true, force: true })
}
if (candidates.length === 0) console.log('no session dirs found')
