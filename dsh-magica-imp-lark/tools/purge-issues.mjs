/**
 * 清理测试数据：删除/归档共享库里由 IM 桥创建的测试 issue（默认**删除**）。
 *
 * 用法：
 *   node tools/purge-issues.mjs [--title 测1 - ,DSH 助手 - ] [--mode delete|abandon] [--dry] [--limit 400]
 *
 * 只按标题前缀筛选，**不会**碰共享库里别人的真实 issue；
 * 删除是 `DELETE /issues/{id}`（status 204），删除后 castboard 同步时会把对应卡片一起收掉。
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
