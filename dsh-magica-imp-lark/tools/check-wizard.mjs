import { createRequire } from 'node:module'
const require = createRequire(import.meta.url)
const { chromium } = require('D:/project-tools/nodejs/node24/node_global/node_modules/playwright')

const url = process.argv[2]
const browser = await chromium.launch()
const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } })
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
await page.waitForTimeout(1_200)
await page.getByRole('button', { name: '创建助手' }).first().click({ timeout: 4_000 }).catch(() => undefined)
await page.waitForTimeout(1_500)
const text1 = await page.evaluate(() => document.body?.innerText ?? '')
console.log('wizard:', text1.includes('助手名称'), text1.includes('人格设定'), text1.includes('技能库'))
await page.locator('.imp-lark-skillToggle').first().click({ timeout: 4_000 }).catch(() => undefined)
await page.waitForTimeout(800)
const options = await page.locator('.imp-lark-skillOption').count()
console.log('skill options:', options)
if (options > 0) {
  await page.locator('.imp-lark-skillOption input').first().check({ timeout: 3_000 }).catch(async () => {
    await page.locator('.imp-lark-skillOption').first().click({ timeout: 3_000 }).catch(() => undefined)
  })
}
await page.waitForTimeout(500)
const kv = await page.locator('.imp-lark-kvRow').count()
console.log('selected kv rows:', kv)
await page.getByRole('button', { name: '生成二维码' }).first().click({ timeout: 4_000 }).catch(() => undefined)
await page.waitForTimeout(2_000)
const after = await page.evaluate(() => document.body?.innerText ?? '')
const notice = after.split('\n').map(line => line.trim()).filter(line => line.includes('✓') || line.includes('失败')).slice(-2)
console.log('submit notice:', notice.join(' | '), '| back to list:', after.includes('创建助手'))
await page.screenshot({ path: 'research/wizard.png' })
console.log('errors:', errors.length)
for (const error of errors.slice(0, 5)) console.log(' !', error)
await browser.close()
