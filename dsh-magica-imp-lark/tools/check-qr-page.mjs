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
await page.waitForTimeout(1_200)
await page.locator('.imp-lark-actions .imp-lark-btn.primary').first().click({ timeout: 4_000 }).catch(() => undefined)
await page.waitForTimeout(1_200)
await page.locator('.imp-lark-input').first().fill('测试二维码').catch(() => undefined)
await page.locator('.imp-lark-actions .imp-lark-btn.primary').first().click({ timeout: 4_000 }).catch(() => undefined)
await page.waitForTimeout(4_000)
const img = await page.locator('.imp-lark-qrImage').count()
const link = await page.locator('.imp-lark-qrLink').count()
const linkText = await page.locator('.imp-lark-qrLink').first().innerText().catch(() => '')
const state = await page.locator('.imp-lark-qrState').first().innerText().catch(() => '')
console.log('qr page img:', img, '| link:', link, '| linkText:', linkText, '| state:', state)
await page.screenshot({ path: 'research/qr-page.png' })
await browser.close()
