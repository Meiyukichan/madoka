import { createRequire } from 'node:module'
const require = createRequire(import.meta.url)
const { chromium } = require('D:/project-tools/nodejs/node24/node_global/node_modules/playwright')

const url = process.argv[2]
const browser = await chromium.launch()
const context = await browser.newContext({ viewport: { width: 1440, height: 900 } })
const page = await context.newPage()
const errors = []
page.on('pageerror', error => errors.push(String(error).slice(0, 200)))
page.on('console', message => { if (message.type() === 'error') errors.push(message.text().slice(0, 200)) })
await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 30_000 })
await page.waitForTimeout(5_000)
for (let attempt = 0; attempt < 4; attempt += 1) {
  await page.locator('text=Settings').last().click({ timeout: 4_000 }).catch(() => undefined)
  await page.locator('text=设置').last().click({ timeout: 2_000 }).catch(() => undefined)
  const found = await page.getByText('我的助手', { exact: true }).first().waitFor({ timeout: 2_000 }).then(() => true).catch(() => false)
  if (found) break
}
await page.getByText('我的助手', { exact: true }).first().click({ timeout: 4_000 }).catch(() => undefined)
await page.waitForTimeout(1_500)

const state = await context.request.get('http://127.0.0.1:3085/plugins/@meiyukichan/dsh-magica-imp-lark/api/state')
console.log('API state:', state.status(), (await state.text()).slice(0, 200))

const readBadge = async () => (await page.evaluate(() => document.body?.innerText ?? '')).split('\n').find(line => line.includes('已连接') || line.includes('未连接') || line.includes('Connected') || line.includes('Disconnected')) ?? ''

console.log('badge before:', await readBadge())
await page.getByRole('button', { name: 'more' }).first().click({ timeout: 4_000 }).catch(() => undefined)
await page.waitForTimeout(400)
await page.getByText('断开', { exact: true }).first().click({ timeout: 4_000 }).catch(() => undefined)
await page.waitForTimeout(1_200)
console.log('badge after disconnect:', await readBadge())
await page.getByRole('button', { name: 'more' }).first().click({ timeout: 4_000 }).catch(() => undefined)
await page.waitForTimeout(400)
await page.getByText('重连', { exact: true }).first().click({ timeout: 4_000 }).catch(() => undefined)
await page.waitForTimeout(2_000)
console.log('badge after reconnect:', await readBadge())
await page.getByRole('button', { name: '创建助手' }).first().click({ timeout: 4_000 }).catch(() => undefined)
await page.waitForTimeout(1_500)
const text = await page.evaluate(() => document.body?.innerText ?? '')
const notice = text.split('\n').map(line => line.trim()).filter(line => line.includes('✓') || line.includes('失败') || line.includes('Failed')).slice(0, 3)
console.log('notice:', notice.join(' | '))
await page.screenshot({ path: 'research/settings.png' })
console.log('errors:', errors.length)
for (const error of errors.slice(0, 5)) console.log(' !', error)
await browser.close()
