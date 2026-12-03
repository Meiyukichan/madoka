import { createRequire } from 'node:module'
const require = createRequire(import.meta.url)
const { chromium } = require('D:/project-tools/nodejs/node24/node_global/node_modules/playwright')

const url = process.argv[2]
const browser = await chromium.launch()
const page = await browser.newPage({ viewport: { width: 1440, height: 900 } })
await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 30_000 })
await page.waitForTimeout(5_000)
for (let attempt = 0; attempt < 3; attempt += 1) {
  await page.locator('text=Settings').last().click({ timeout: 5_000 }).catch(() => undefined)
  const opened = await page.getByText('English', { exact: true }).first().waitFor({ timeout: 4_000 }).then(() => true).catch(() => false)
  if (opened) break
}
await page.getByText('English', { exact: true }).first().click({ timeout: 5_000 }).catch(() => undefined)
await page.waitForTimeout(800)
const zh = page.getByText('中文', { exact: false }).first()
const picked = await zh.click({ timeout: 4_000 }).then(() => true).catch(() => false)
await page.waitForTimeout(2_500)
const nav = await page.getByText('IM 助手', { exact: true }).first().waitFor({ timeout: 5_000 }).then(() => true).catch(() => false)
if (nav) await page.getByText('IM 助手', { exact: true }).first().click({ timeout: 4_000 }).catch(() => undefined)
await page.waitForTimeout(1_500)
await page.screenshot({ path: 'research/settings-zh.png' })
const text = await page.evaluate(() => document.body?.innerText ?? '')
console.log('picked 中文:', picked, '| nav 中文:', nav, '| has 飞书:', text.includes('飞书'), '| has 单聊:', text.includes('单聊'))
await browser.close()
