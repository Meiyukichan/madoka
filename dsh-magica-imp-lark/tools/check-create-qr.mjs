import { createRequire } from 'node:module'
const require = createRequire(import.meta.url)
const { chromium } = require('D:/project-tools/nodejs/node24/node_global/node_modules/playwright')

const url = process.argv[2]
const browser = await chromium.launch()
const page = await browser.newPage()
await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 30_000 })
await page.waitForTimeout(2_000)

const started = await page.evaluate(async () => {
  const response = await fetch('/lark-api/assistant/create-start', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name: '测试助手', persona: '严谨的工程师', skills: ['dsh-plugins-principles'] }),
  })
  return { status: response.status, body: await response.text() }
})
console.log('create-start:', started.status, started.body.slice(0, 260))

let id
try { id = JSON.parse(started.body).id } catch { id = undefined }
if (id !== undefined) {
  for (let attempt = 0; attempt < 3; attempt += 1) {
    await page.waitForTimeout(2_000)
    const status = await page.evaluate(async id => {
      const response = await fetch(`/lark-api/assistant/create-status?id=${encodeURIComponent(id)}`)
      return { status: response.status, body: await response.text() }
    }, id)
    console.log('status:', status.status, status.body.slice(0, 200))
  }
}
await browser.close()
