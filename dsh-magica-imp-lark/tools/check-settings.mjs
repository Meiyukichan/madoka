import { createRequire } from 'node:module'
const require = createRequire(import.meta.url)
const { chromium } = require('D:/project-tools/nodejs/node24/node_global/node_modules/playwright')

const url = process.argv[2]
const browser = await chromium.launch()
const page = await browser.newPage()
const errors = []
page.on('console', m => { if (m.type() === 'error') errors.push(m.text().slice(0, 200)) })
page.on('pageerror', e => errors.push(`pageerror: ${String(e).slice(0, 200)}`))
await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 30_000 })
await page.waitForTimeout(4_000)
const clicked = await page.getByText('Settings', { exact: false }).first().click().then(() => true).catch(() => false)
await page.waitForTimeout(3_000)
const text = await page.evaluate(() => document.body?.innerText ?? '')
const hasSettings = text.includes('Settings')
const hasImp = text.includes('IM 助手') || text.includes('IM Assistants')
console.log('clicked Settings:', clicked, '| hasSettings:', hasSettings, '| has IM 助手:', hasImp, '| errors:', errors.length)
for (const line of text.split('\n').slice(0, 12)) if (line.trim() !== '') console.log(' >', line.trim().slice(0, 60))
for (const error of errors.slice(0, 6)) console.log(' !', error)
await browser.close()
