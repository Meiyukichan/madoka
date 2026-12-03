import { createRequire } from 'node:module'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

const require = createRequire(import.meta.url)
const { chromium } = require('D:/project-tools/nodejs/node24/node_global/node_modules/playwright')
const out = join(import.meta.dirname, '..', 'research', 'raw')
mkdirSync(out, { recursive: true })

const pages = [
  ['external-group', 'https://open.feishu.cn/document/develop-robots/add-bot-to-external-group'],
]

const browser = await chromium.launch()
const page = await browser.newPage({ locale: 'zh-CN' })
for (const [slug, url] of pages) {
  try {
    await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 45_000 })
    await page.waitForTimeout(4_000)
    const text = await page.evaluate(() => document.body?.innerText ?? '')
    writeFileSync(join(out, `${slug}.txt`), `URL: ${url}\n\n${text}\n`, 'utf8')
    console.log(`${slug}: ${String(text.length)} chars`)
  } catch (error) {
    console.log(`${slug}: FAILED ${String(error).slice(0, 120)}`)
  }
}
await browser.close()
