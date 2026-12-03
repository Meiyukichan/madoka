import { createRequire } from 'node:module'
const require = createRequire(import.meta.url)
const { chromium } = require('D:/project-tools/nodejs/node24/node_global/node_modules/playwright')

const url = process.argv[2]
const browser = await chromium.launch()
const context = await browser.newContext({ viewport: { width: 1440, height: 900 } })
const page = await context.newPage()
const logs = []
page.on('console', m => logs.push(`${m.type()}: ${m.text().slice(0, 200)}`))
page.on('pageerror', e => logs.push(`pageerror: ${String(e).slice(0, 300)}`))
await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 30_000 })
await page.waitForTimeout(5_000)
await page.waitForTimeout(1_000)
const SECTION_LABELS = ['我的助手', 'IM Assistants', 'IM 助手']
let openedLabel
for (let attempt = 0; attempt < 4; attempt += 1) {
  await page.locator('text=Settings').last().click({ timeout: 5_000 }).catch(() => undefined)
  await page.locator('text=设置').last().click({ timeout: 2_000 }).catch(() => undefined)
  for (const label of SECTION_LABELS) {
    const found = await page.getByText(label, { exact: true }).first().waitFor({ timeout: 2_000 }).then(() => true).catch(() => false)
    if (found) { openedLabel = label; break }
  }
  if (openedLabel !== undefined) break
}
if (openedLabel !== undefined) await page.getByText(openedLabel, { exact: true }).first().click({ timeout: 4_000 }).catch(() => undefined)
await page.waitForTimeout(2_000)
await page.screenshot({ path: 'research/settings.png' })
const text = await page.evaluate(() => document.body?.innerText ?? '')
console.log('opened label:', openedLabel)
console.log('section content:', text.includes('飞书') || text.includes('Lark'), '| has status:', text.includes('已连接') || text.includes('Connected'))
console.log('buttons:', text.includes('创建助手') || text.includes('Create assistant'))
const menuOpened = await page.getByRole('button', { name: 'more' }).first().click({ timeout: 4_000 }).then(() => true).catch(() => false)
await page.waitForTimeout(600)
const afterMenu = await page.evaluate(() => document.body?.innerText ?? '')
console.log('menu open:', menuOpened, '| items:', ['编辑', '断开', '重连', '白名单设置', '删除'].every(item => afterMenu.includes(item)))
await page.screenshot({ path: 'research/settings.png' })
const lines = text.split('\n').map(line => line.trim()).filter(line => line !== '')
console.log('settings text head:', lines.slice(0, 24).join(' | '))
const combo = await page.evaluate(() => {
  const boot = globalThis.__DSH_BOOT__
  const entry = boot?.entries?.find(item => item.id.includes('dsh-magica-imp'))
  return entry?.url
})
if (combo !== undefined) {
  const res = await context.request.get(`http://127.0.0.1:3085/${combo}`)
  const body = await res.text()
  console.log('combo', res.status(), body.length, 'has imp-integrations:', body.includes('imp-integrations'), 'has IM 助手:', body.includes('IM 助手'))
}
const marker = await page.evaluate(() => globalThis.__IMP_CLIENT_LOADED__ === true)
void marker
console.log('logs:', logs.length)
for (const log of logs.filter(item => !item.startsWith('log:')).slice(0, 10)) console.log(' -', log)
await browser.close()
