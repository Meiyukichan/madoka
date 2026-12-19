import { createRequire } from 'node:module'
const require = createRequire(import.meta.url)
const { chromium } = require('D:/project-tools/nodejs/node24/node_global/node_modules/playwright')

const url = process.argv[2]
const browser = await chromium.launch()
const page = await browser.newPage()
await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 30_000 })
await page.waitForTimeout(2_000)

const api = async (path, body) => page.evaluate(async ({ path, body }) => {
  const response = await fetch(`/lark-api${path}`, {
    method: body === undefined ? 'GET' : 'POST',
    headers: body === undefined ? {} : { 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
  const text = await response.text()
  return { status: response.status, text: text.slice(0, 240) }
}, { path, body })

console.log('state:', JSON.stringify(await api('/state')))
console.log('disconnect:', JSON.stringify(await api('/disconnect', {})))
console.log('state after disconnect:', JSON.stringify(await api('/state')))
console.log('reconnect:', JSON.stringify(await api('/reconnect', {})))
console.log('state after reconnect:', JSON.stringify(await api('/state')))
console.log('allowlist:', JSON.stringify(await api('/allowlist', { ids: [process.env['LARK_ALLOWLIST_ID'] ?? 'ou_example'] })))
console.log('state after allowlist:', JSON.stringify(await api('/state')))
await browser.close()
