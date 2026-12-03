import { createRequire } from 'node:module'
const require = createRequire(import.meta.url)
const { chromium } = require('D:/project-tools/nodejs/node24/node_global/node_modules/playwright')

const url = process.argv[2]
const browser = await chromium.launch()
const page = await browser.newPage()
await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 30_000 })
await page.waitForTimeout(2_000)

const call = async (path, body) => page.evaluate(async ({ path, body }) => {
  const response = await fetch(`/lark-api${path}`, {
    method: body === undefined ? 'GET' : 'POST',
    headers: body === undefined ? {} : { 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
  return { status: response.status, body: await response.text() }
}, { path, body })

console.log('state before:', (await call('/state')).body.slice(0, 200))
const deleted = await call('/delete', {})
console.log('delete:', deleted.status, deleted.body.slice(0, 160))
console.log('state after:', (await call('/state')).body.slice(0, 200))
await browser.close()
