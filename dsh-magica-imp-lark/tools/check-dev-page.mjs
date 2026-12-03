import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)
const { chromium } = require('D:/project-tools/nodejs/node24/node_global/node_modules/playwright')

const url = process.argv[2]
if (url === undefined) {
  console.error('用法：node tools/check-dev-page.mjs "<带 token 的 URL>"')
  process.exit(2)
}

const browser = await chromium.launch()
const page = await browser.newPage()
const errors = []
page.on('console', message => {
  if (message.type() === 'error') errors.push(message.text().slice(0, 300))
})
page.on('pageerror', error => errors.push(`pageerror: ${String(error).slice(0, 300)}`))
const response = await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 30_000 })
await page.waitForTimeout(6_000)
const title = await page.title()
const text = (await page.evaluate(() => document.body?.innerText ?? '')).slice(0, 1200)
console.log('HTTP', response?.status(), 'title=', title)
console.log('text:', text.replace(/\n+/g, ' | ').slice(0, 500))
console.log('errors:', errors.length)
for (const error of errors.slice(0, 10)) console.log(' -', error)
await browser.close()
