import { createRequire } from 'node:module'
const require = createRequire(import.meta.url)
const { chromium } = require('D:/project-tools/nodejs/node24/node_global/node_modules/playwright')

const url = process.argv[2]
const browser = await chromium.launch()
const context = await browser.newContext()
const page = await context.newPage()
const seen = []
page.on('response', async res => {
  const u = res.url()
  if (u.includes('/plugins/')) seen.push(`${res.status()} ${u.replace('http://127.0.0.1:3085', '').slice(0, 160)}`)
})
await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 30_000 })
await page.waitForTimeout(6_000)

const boot = await page.evaluate(() => {
  const value = globalThis.__DSH_BOOT__
  if (value === undefined) return '<no __DSH_BOOT__>'
  try { return JSON.stringify(value).slice(0, 4000) } catch { return '<unserializable>' }
})
console.log('plugin requests:', seen.length)
for (const line of seen.slice(0, 15)) console.log('  ', line)
const hit = String(boot).includes('dsh-magica-imp')
const ids = await page.evaluate(() => {
  const boot = globalThis.__DSH_BOOT__
  return boot === undefined || boot.entries === undefined ? [] : boot.entries.map(entry => entry.id)
})
console.log('entry ids:', ids.join(' | '))
const impEntry = await page.evaluate(() => {
  const boot = globalThis.__DSH_BOOT__
  if (boot === undefined || boot.entries === undefined) return undefined
  return boot.entries.find(entry => entry.id.includes('dsh-magica-imp'))
})
console.log('imp entry:', JSON.stringify(impEntry))
if (impEntry !== undefined) {
  const res = await context.request.get(`http://127.0.0.1:3085/${impEntry.url}`)
  console.log('imp combo ->', res.status(), (await res.body()).length, 'bytes')
}
console.log('boot contains dsh-magica-imp:', hit)
if (hit) {
  const idx = String(boot).indexOf('dsh-magica-imp')
  console.log('boot slice:', String(boot).slice(Math.max(0, idx - 200), idx + 300))
} else {
  console.log('boot head:', String(boot).slice(0, 600))
}
await browser.close()
