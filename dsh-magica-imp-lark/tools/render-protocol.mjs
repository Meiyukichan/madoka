/**
 * 渲染某个助手的 `imp_<label>_protocol`，与 `docs/plan-imp-sdk.md` §6.6 对照用。
 *
 * 用法：node tools/render-protocol.mjs <impAppId> [--track <trackId>]
 */
import { join } from 'node:path'
import { homedir } from 'node:os'

const impLib = 'file:///D:/project-code/llm/madoka/dsh-magica-imp/lib/index.js'
const appId = process.argv[2]
const trackArg = process.argv.indexOf('--track') === -1 ? undefined : process.argv[process.argv.indexOf('--track') + 1]
if (appId === undefined) {
  console.error('usage: node tools/render-protocol.mjs <impAppId> [--track <trackId>]')
  process.exit(2)
}

const imp = await import(impLib)
const root = join(homedir(), '.dsh', 'storages', 'imp')
const templates = new imp.TemplateRegistry({ root })
const apps = new imp.AppRegistry({ root, templates })
apps.ready()
const tracks = new imp.TrackRegistry({ root, log: () => undefined })
const app = apps.get(appId)
if (app === undefined) {
  console.error(`unknown app ${appId}`)
  process.exit(2)
}
const label = templates.get(app.templateId)?.label ?? 'lark'
const list = tracks.tracksOf(appId)
const track = trackArg === undefined ? list[0] : list.find(item => item.trackId === trackArg)
if (track === undefined) {
  console.error(`no track for ${appId}`)
  process.exit(2)
}

console.log(imp.buildProtocolXml({
  label,
  channelLabel: track.label,
  trackId: track.trackId,
  mainIssueId: track.issueId ?? '',
  issuesPath: 'issues.json',
  disciplinePath: 'persona/discipline.md',
}))
console.log('\n--- 诊断 ---')
console.log(`template=${app.templateId} label=${label} track=${track.trackId} channelLabel=${JSON.stringify(track.label)} issue=${track.issueId ?? '(无)'}`)
