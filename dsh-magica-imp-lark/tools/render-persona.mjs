/**
 * Dev check: render an assistant's `<imp_<label>_persona>` verbatim to inspect
 * details like the skill library / memory library / character / bot (without running a session).
 *
 * Usage: node tools/render-persona.mjs <impAppId> [label]
 */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { homedir } from 'node:os'

const lib = 'file:///D:/project-code/llm/madoka/dsh-magica-imp/lib/index.js'
const imp = await import(lib)

const appId = process.argv[2]
if (appId === undefined) {
  console.error('missing impAppId')
  process.exit(2)
}
const label = process.argv[3] ?? 'lark'

const root = join(homedir(), '.dsh', 'storages', 'imp')
const templates = new imp.TemplateRegistry({ root })
const apps = new imp.AppRegistry({ root, templates })
apps.ready()
const app = apps.get(appId)
if (app === undefined) {
  console.error(`unknown app ${appId}`)
  process.exit(2)
}
const track = apps.list().length > 0 ? undefined : undefined
void track

const dir = app.libraryDir
const read = file => {
  try {
    return readFileSync(file, 'utf8')
  } catch {
    return undefined
  }
}

const { loadPersonaContext, buildPersonaXml } = imp
const personaInput = loadPersonaContext({
  app,
  templateLabel: label,
  templateId: app.templateId,
  templateName: '飞书助手',
  // Parse discipline rules from the file just like the runtime, so the sample matches real injection.
  disciplineRules: imp.readDisciplineRules(join(dir, 'persona', 'discipline.md')),
})
const xml = buildPersonaXml({ ...personaInput, channels: [], blocks: [] })
console.log(xml)

console.log('\n--- 诊断 ---')
console.log(`bot=${JSON.stringify(app.account?.bot ?? '')} owner=${JSON.stringify(app.account?.owner ?? '')}`)
console.log(`person.md=${(read(join(dir, 'persona', 'person.md')) ?? '').trim().slice(0, 60)}`)
console.log(`character.md bytes=${(read(join(dir, 'persona', 'character.md')) ?? '').length}`)
console.log(`skills.json=${(read(join(dir, 'skills.json')) ?? '(缺失)').trim()}`)
