/**
 * Push every IM-bridge-created issue in the shared library to a terminal state (default `abandoned`) so the next message creates a new one.
 *
 * Usage:
 *   node tools/archive-issues.mjs [--status abandoned|success] [--source im] [--dry]
 *
 * Note: these issues belong to the shared library (teamwork service) and are unrelated to castboard's lease;
 * but writes sync into castboard's projection, so they show up under the "history/terminal" group in the UI.
 */
const { CastboardClient } = await import('file:///D:/project-code/llm/madoka/dsh-magica-teamwork/lib/index.js')

function argOf(name) {
  const index = process.argv.indexOf(`--${name}`)
  return index === -1 ? undefined : process.argv[index + 1]
}

const status = argOf('status') ?? 'abandoned'
const source = argOf('source') ?? 'im'
const dry = process.argv.includes('--dry')
const terminal = new Set(['success', 'failed', 'abandoned'])

const client = new CastboardClient()
const collected = []
let page = 1
for (;;) {
  const pageResult = await client.issue.list.call(client.issue, { pageSize: 100, page })
  const items = pageResult?.data?.items ?? []
  collected.push(...items)
  const total = pageResult?.data?.total ?? items.length
  if (items.length === 0 || collected.length >= total || page >= 20) break
  page += 1
}

const targets = collected.filter(item => {
  if (source !== '' && item.source !== undefined && item.source !== source) return false
  return !terminal.has(String(item.status))
})

console.log(`issues scanned=${collected.length} targets=${targets.length} status=${status} dry=${dry}`)
for (const item of targets) {
  const id = String(item.issueId ?? item.id)
  const title = String(item.title ?? '').slice(0, 40)
  if (dry) {
    console.log(`  [dry] ${id} ${item.status} ${title}`)
    continue
  }
  const result = await client.issue.replace.call(client.issue, id, { status })
  console.log(`  ${result?.ok === false ? '✗' : '✓'} ${id} ${item.status} → ${status}  ${title}`)
}
