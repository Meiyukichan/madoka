import { createRequire } from 'node:module'
const require = createRequire(import.meta.url)
const { chromium } = require('D:/project-tools/nodejs/node24/node_global/node_modules/playwright')

const base = 'http://127.0.0.1:3085'
const url = process.argv[2]
const browser = await chromium.launch()
const context = await browser.newContext()
const page = await context.newPage()
const errors = []
page.on('console', m => { if (m.type() === 'error') errors.push(m.text().slice(0, 160)) })
await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 30_000 })
await page.waitForTimeout(3_000)

const clientUrl = `${base}/plugins/@meiyukichan/dsh-magica-imp/client.js`
const res = await context.request.get(clientUrl)
const body = res.ok() ? (await res.text()).slice(0, 120).replace(/\n/g, ' ') : ''
console.log('client.js ->', res.status(), res.ok() ? `${(await res.body()).length} bytes` : '')
if (body !== '') console.log('  head:', body)

await page.getByText('Settings', { exact: false }).first().click().catch(() => undefined)
await page.waitForTimeout(3_000)
const items = await page.evaluate(() => Array.from(document.querySelectorAll('[role="tab"], nav a, a, button')).map(el => el.textContent?.trim() ?? '').filter(t => t !== '').slice(0, 60))
const text = await page.evaluate(() => document.body?.innerText ?? '')
console.log('nav items:', [...new Set(items)].filter(t => t.length <= 12).slice(0, 30).join(' | '))
console.log('has IM:', text.includes('IM 助手') || text.includes('IM Assistants'), '| errors:', errors.length)
for (const error of errors.slice(0, 6)) console.log(' !', error)
await browser.close()
