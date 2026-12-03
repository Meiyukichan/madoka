import { createRequire } from 'node:module'
const require = createRequire(import.meta.url)
const { chromium } = require('D:/project-tools/nodejs/node24/node_global/node_modules/playwright')

const url = process.argv[2]
const browser = await chromium.launch()
const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } })
await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 30_000 })
await page.waitForTimeout(5_000)
for (let attempt = 0; attempt < 4; attempt += 1) {
  await page.locator('text=Settings').last().click({ timeout: 4_000 }).catch(() => undefined)
  await page.locator('text=设置').last().click({ timeout: 2_000 }).catch(() => undefined)
  const found = await page.getByText('我的助手', { exact: true }).first().waitFor({ timeout: 2_000 }).then(() => true).catch(() => false)
  if (found) break
}
await page.getByText('我的助手', { exact: true }).first().click({ timeout: 4_000 }).catch(() => undefined)
await page.waitForTimeout(2_000)
const cards = await page.locator('.imp-lark-card').count()
const names = await page.locator('.imp-lark-name').allInnerTexts().catch(() => [])
const meta = await page.locator('.imp-lark-meta').allInnerTexts().catch(() => [])
console.log('assistants:', cards, JSON.stringify(names))
console.log('meta:', JSON.stringify(meta))
await page.screenshot({ path: 'research/assistants.png' })
await browser.close()
