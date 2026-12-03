import { createRequire } from 'node:module'
const require = createRequire(import.meta.url)
const { chromium } = require('D:/project-tools/nodejs/node24/node_global/node_modules/playwright')

const url = process.argv[2]
const browser = await chromium.launch()
const page = await browser.newPage()
await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 30_000 })
await page.waitForTimeout(2_000)

const post = async (path, body) => page.evaluate(async ({ path, body }) => {
  const response = await fetch(`/lark-api${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  })
  return { status: response.status, body: await response.text() }
}, { path, body })

console.log('skills:', JSON.stringify(await page.evaluate(async () => {
  const response = await fetch('/lark-api/skills')
  return (await response.json()).skills?.length ?? -1
})))

const created = await post('/assistant', {
  action: 'create',
  name: '测试助手',
  persona: '你是一位严谨的后端工程师。',
  skills: ['dsh-plugins-principles'],
})
console.log('create:', created.status, created.body.slice(0, 240))
await browser.close()
