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
await page.getByRole('button', { name: 'more' }).first().click({ timeout: 4_000 }).catch(() => undefined)
await page.waitForTimeout(300)
await page.getByText('编辑', { exact: true }).first().click({ timeout: 4_000 }).catch(() => undefined)
await page.waitForTimeout(1_200)
const nameValue = await page.locator('.imp-lark-input').first().inputValue().catch(() => '')
const personaValue = await page.locator('.imp-lark-textarea').first().inputValue().catch(() => '')
const primary = await page.locator('.imp-lark-actions .imp-lark-btn.primary').first().innerText().catch(() => '')
console.log('edit prefill name:', JSON.stringify(nameValue), '| persona:', JSON.stringify(personaValue), '| primary:', primary)
await page.screenshot({ path: 'research/edit.png' })
await page.locator('.imp-lark-actions .imp-lark-btn.primary').first().click({ timeout: 4_000 }).catch(() => undefined)
await page.waitForTimeout(1_500)
const text = await page.evaluate(() => document.body?.innerText ?? '')
console.log('saved notice:', text.includes('已保存'), '| back to list:', text.includes('DSH 助手'))
await browser.close()
