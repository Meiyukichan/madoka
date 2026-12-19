/**
 * Clean test data: delete/archive IM-bridge-created test issues in the shared library (default **delete**).
 *
 * Usage:
 *   node tools/purge-issues.mjs [--title "<comma-separated-title-prefixes>"] [--mode delete|abandon] [--dry] [--limit 400]
 *
 * Filters only by title prefix and **never** touches anyone else's real issues in the shared library;
 * deletion is `DELETE /issues/{id}` (status 204), and castboard drops the matching cards when it syncs afterwards.
 */
const { CastboardClient } = await import('file:///D:/project-code/llm/madoka/dsh-magica-teamwork/lib/index.js')

function argOf(name) {
  const index = process.argv.indexOf(`--${name}`)
  return index === -1 ? undefined : process.argv[index + 1]
}

const prefixes = (argOf('title') ?? '测1 - ,DSH 助手 - ,测试助手 - ').split(',').map(item => item.trim()).filter(Boolean)
const mode = argOf('mode') ?? 'delete'
const dry = process.argv.includes('--dry')
const limit = Number(argOf('limit') ?? '400')

const client = new CastboardClient()
const rows = []
let page = 1
for (;;) {
  const result = await client.issue.list.call(client.issue, { pageSize: 100, page })
  const items = result?.data?.items ?? []
  rows.push(...items)
  const total = Number(result?.data?.total ?? rows.length)
  if (items.length === 0 || rows.length >= total || page >= 10 || rows.length >= limit) break
  page += 1
}

const targets = rows.filter(item => prefixes.some(prefix => String(item.title ?? '').startsWith(prefix)))
console.log(`scanned=${rows.length} targets=${targets.length} mode=${mode} dry=${dry}`)

let ok = 0
let failed = 0
for (const item of targets) {
  const id = String(item.issueId ?? item.id)
  if (dry) {
    console.log(`  [dry] ${id} ${item.status}  ${String(item.title ?? '').slice(0, 40)}`)
    continue
  }
  const result = mode === 'abandon'
    ? await client.issue.replace.call(client.issue, id, { status: 'abandoned' })
    : await client.raw(`/issues/${id}`, { method: 'DELETE' })
  if (result?.ok === false) {
    failed += 1
    console.log(`  ✗ ${id} ${result.code ?? ''} ${result.reason ?? ''}`)
  } else {
    ok += 1
  }
}

console.log(dry ? 'dry run only' : `deleted/archived=${ok} failed=${failed}`)
