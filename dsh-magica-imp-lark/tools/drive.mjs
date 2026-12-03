/**
 * Dev driver: feed one inbound message into imp exactly the way an IM plugin does.
 *
 * Usage:
 *   node tools/drive.mjs --app <impAppId> --track <trackId> --text "你好" [--chat <chatId>] [--msg <id>]
 *   node tools/drive.mjs --list                 # 列出 imp 里的助手应用与频道
 *
 * 只走 imp 的公开 SDK（AppRegistry / TrackRegistry / MessageRouter + teamwork 网关），
 * 不碰 lark 的凭据，也不直接写 issue——所有库操作都由 imp 完成，和真实链路一致。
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

const appId = argOf('app')
const trackId = argOf('track')
const text = argOf('text') ?? '你好'
if (appId === undefined || trackId === undefined) {
  console.error('missing --app / --track（用 --list 查看）')
  process.exit(2)
}

const gateway = imp.createTeamworkGateway({ log: write })
const router = new imp.MessageRouter({ apps, tracks, maxAttachments: config.maxAttachments, log: write })
// 与 ImpService.useGateway 一致：tracks（建单/查状态）与 messages（写评论）都要拿到网关。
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
