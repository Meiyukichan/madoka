/**
 * 把共享库里由 IM 桥创建的 issue 全部推到终态（默认 `abandoned`），让下一次消息重新建单。
 *
 * 用法：
 *   node tools/archive-issues.mjs [--status abandoned|success] [--source im] [--dry]
 *
 * 注意：这些 issue 属于共享库（teamwork 服务），与 castboard 的租约无关；
 * 但写完 castboard 会同步到它的投影里，UI 上就出现在“历史/终态”分组。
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
