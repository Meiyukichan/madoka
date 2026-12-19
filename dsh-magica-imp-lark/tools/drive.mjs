/**
 * Dev driver: feed one inbound message into imp exactly the way an IM plugin does.
 *
 * Usage:
 *   node tools/drive.mjs --app <impAppId> --track <trackId> --text "hello" [--chat <chatId>] [--msg <id>]
 *   node tools/drive.mjs --list                 # list assistant apps and channels in imp
 *
 * Uses only imp's public SDK (AppRegistry / TrackRegistry / MessageRouter + teamwork gateway),
 * touches no lark credentials, and never writes issues directly — all library operations go through imp, matching the real path.
 */
import { homedir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

const SDK = pathToFileURL(join(import.meta.dirname, '..', '..', 'dsh-magica-imp', 'lib', 'sdk.js')).href
const imp = await import(SDK)

function argOf(name) {
  const index = process.argv.indexOf(`--${name}`)
  return index === -1 ? undefined : process.argv[index + 1]
}
const has = name => process.argv.includes(`--${name}`)

const config = imp.resolveConfig({})
const write = (level, event, detail) => { console.log(`[${level}] ${event}: ${detail}`) }

const apps = new imp.AppRegistry({ root: config.root, templates: new imp.TemplateRegistry({ root: config.root }) })
apps.ready()
const tracks = new imp.TrackRegistry({ root: config.root, apps, device: () => config.device, log: write })
tracks.ready()

if (has('list')) {
  for (const app of apps.list()) {
    console.log(`app ${app.appId} "${app.name}" template=${app.templateId} owner=${app.account.owner || '(空)'}`)
    for (const track of tracks.tracksOf(app.appId)) {
      console.log(`  track ${track.trackId} label="${track.label}" issue=${track.issueId ?? '(无)'} last=${track.lastMsgId ?? '-'}`)
    }
  }
  process.exit(0)
}

// Clear all channels of an assistant (used to rebuild issues / sessions in tests)
const clearTracksOf = argOf('clear-tracks')
if (clearTracksOf !== undefined) {
  tracks.removeApp(clearTracksOf)
  console.log(`cleared tracks of ${clearTracksOf}`)
  process.exit(0)
}

// Remove assistants not backed by a real platform app (test leftovers)
const removeId = argOf('remove')
if (removeId !== undefined) {
  const removed = await apps.remove(removeId, {})
  console.log('remove →', JSON.stringify(removed))
  process.exit(removed.ok ? 0 : 1)
}

const appId = argOf('app')
let trackId = argOf('track')
const text = argOf('text') ?? '你好'
if (appId === undefined || (trackId === undefined && !has('new-track'))) {
  console.error('missing --app / --track（用 --list 查看；或加 --new-track 新建频道）')
  process.exit(2)
}

// Match lark's first-message behavior: create a channel if there is none.
if (has('new-track')) {
  const created = tracks.createTrack(appId, { label: argOf('label') ?? '单聊自测' })
  trackId = created.trackId
  console.log(`new track ${trackId}`)
}

const gateway = imp.createTeamworkGateway({ log: write })
const router = new imp.MessageRouter({ apps, tracks, maxAttachments: config.maxAttachments, log: write })
// Match ImpService.useGateway: both tracks (issue creation/status) and messages (comments) need the gateway.
tracks.setGateway(gateway)
router.setGateway(gateway)

const msgId = argOf('msg') ?? `drive-${Date.now()}`
const result = await router.send({
  appId,
  trackId,
  author: { account: 'ou_driver', displayName: 'driver' },
  text,
  msgId,
})
console.log('send →', JSON.stringify(result, null, 2))
