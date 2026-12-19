/**
 * Search box: by name, by category, same-source filtering across zones.
 *
 * All assertions **adapt to the actual tools in the current profile**: the dev profile's tool
 * list varies with presets/plugins (21 and 50 have both been observed), so hard-coded names like
 * `job_*` would drift with the environment.
 */
import assert from 'node:assert/strict'
import { after, before, describe, it } from 'node:test'
import {
  chooseWorkspaceAt, ensureAbility, launchBrowser, newPage, openAbility, pillNames, searchInput, settle,
  startServer, zoneCounts,
} from './harness.mjs'

let server
let browser
let page

async function search(text) {
  await searchInput(page).fill(text)
  await page.waitForTimeout(250)
}

/** Wait until at least `minimum` pills appear in the zone (the DOM needs a moment to come back after clearing search). */
async function waitPills(zone = 0, minimum = 1) {
  let names = []
  for (let i = 0; i < 60 && names.length < minimum; i++) {
    await page.waitForTimeout(150)
    names = await pillNames(page, zone)
    // Still empty on the 10th try → the panel may have been reclaimed; reopen once (does not mask search behavior, only avoids false failures)
    if (i === 10 && names.length === 0) await ensureAbility(page, server.url).catch(() => {})
  }
  return names
}

before(async () => {
  server = await startServer()
  browser = await launchBrowser()
  page = await newPage(browser)
  await openAbility(page, server.url)
  await settle(page)
})

after(async () => {
  await browser?.close()
  await server?.stop()
})

describe('按名字搜索', () => {
  it('搜真实工具名的前缀，结果包含它且是子集', async () => {
    await openAbility(page, server.url)
    await settle(page)
    const names = await waitPills(0)
    assert.ok(names.length > 0, '应有工具')
    const sample = [...names].sort()[0]
    const term = sample.split('_')[0]

    await search(term)
    const filtered = await waitPills(0)
    assert.ok(filtered.length > 0, `搜索 "${term}" 应命中`)
    assert.ok(filtered.length <= names.length, '结果应是全集的子集')
    assert.ok(filtered.includes(sample), `"${term}" 的结果应包含 ${sample}`)
    await search('')
  })

  it('搜不存在的词展示空态', async () => {
    await openAbility(page, server.url)
    await settle(page)
    await search('这个工具不存在zzz')
    await page.waitForTimeout(300)
    assert.equal(await page.locator('.rune-zone').nth(0).locator('.rune-pill').count(), 0)
    const emptyNodes = await page.locator('.rune-empty').count()
    const emptyText = await page.getByText(/无匹配|暂无工具/).count()
    assert.ok(emptyNodes > 0 || emptyText > 0, `应有空态（.rune-empty=${emptyNodes}, text=${emptyText}）`)
    await search('')
  })
})

describe('按分类搜索', () => {
  it('搜分类展示名，结果都属于该分类', async () => {
    await openAbility(page, server.url)
    await settle(page)
    const first = page.locator('.rune-zone').nth(0).locator('.rune-group').first()
    const category = await first.getAttribute('data-category')
    // The title node looks like "label + count(3/3)"; removing the trailing count gives the display name;
    // do not assume the span hierarchy (on 0.2.1 it is concatenated text nodes).
    const rawTitle = (await first.locator('.rune-group-title').textContent())?.trim() ?? ''
    const label = rawTitle.replace(/\d+\/\d+$/, '').trim()
    assert.ok(category !== null && label.length > 0, '应能读到第一个分类')

    const inCategory = await page.locator('.rune-zone').nth(0)
      .locator(`.rune-group[data-category="${category}"] .rune-pill`)
      .evaluateAll(nodes => nodes.map(node => node.getAttribute('data-name')))
    assert.ok(inCategory.length > 0, `${category} 组里应有工具`)

    await search(label)
    const filtered = await pillNames(page, 0)
    assert.ok(filtered.length > 0, `搜分类名 "${label}" 应命中`)
    for (const name of filtered) assert.ok(inCategory.includes(name), `${name} 不属于 ${category}`)
    await search('')
  })
})

describe('一个框同时过滤两个 zone', () => {
  it('搜索对两个 zone 同源生效，清空后恢复全量', async () => {
    await openAbility(page, server.url)
    await settle(page)
    await chooseWorkspaceAt(page, 0)
    await settle(page)

    const baseline = await waitPills(0)
    assert.ok(baseline.length > 0, '全局 zone 应有工具')
    const baselineWs = await waitPills(1)
    for (const name of baselineWs) assert.ok(baseline.includes(name), `${name} 应属于全局清单（工作区是继承关系）`)

    const term = [...baseline].sort()[0].split('_')[0]
    await search(term)
    const filtered = await waitPills(0)
    assert.ok(filtered.length > 0, `"${term}" 应命中`)
    const filteredWs = await pillNames(page, 1)
    for (const name of filteredWs) assert.ok(filtered.includes(name), `搜索后 ${name} 应仍在全局结果里（同源过滤）`)
    assert.ok(filteredWs.length > 0, '工作区 zone 不应被过滤空')

    await search('')
    const restored = await waitPills(0)
    assert.deepEqual([...restored].sort(), [...baseline].sort(), '清空后应恢复全量')

    const [enabled, total] = (await zoneCounts(page))[0].split('/').map(Number)
    assert.equal(total, restored.length, '计数里的 total 应等于药丸数')
    assert.ok(enabled <= total)
  })
})
