/**
 * Scrape official Lark docs with playwright: save each URL as plain text for later reading and citation.
 * Usage: node tools/fetch-lark-docs.mjs
 */
import { createRequire } from 'node:module'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

const require = createRequire(import.meta.url)
const playwrightPath = process.env['PLAYWRIGHT_PATH']
  ?? 'D:/project-tools/nodejs/node24/node_global/node_modules/playwright'
const { chromium } = require(playwrightPath)

const OUT = join(import.meta.dirname, '..', 'research', 'raw')
mkdirSync(OUT, { recursive: true })

const pages = [
  ['card-patch', 'https://open.larksuite.com/document/server-docs/im-v1/message-card/patch'],
  ['card-update-guide', 'https://open.larksuite.com/document/feishu-cards/update-feishu-card'],
]
  ['content-structure', 'https://open.larksuite.com/document/server-docs/im-v1/message-content-description/create_json'],
  ['card-components', 'https://open.larksuite.com/document/uAjLw4CM/ukzMukzMukzM/feishu-cards/card-json-v2-components/overview'],
]

const browser = await chromium.launch()
const context = await browser.newContext({ locale: 'zh-CN', viewport: { width: 1440, height: 1000 } })
const page = await context.newPage()

for (const [slug, url] of pages) {
  const started = Date.now()
  try {
    await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 45_000 })
    await page.waitForTimeout(4_000)
    const title = await page.title()
    const text = await page.evaluate(() => document.body?.innerText ?? '')
    writeFileSync(join(OUT, `${slug}.txt`), `URL: ${url}\nTITLE: ${title}\n\n${text}\n`, 'utf8')
    console.log(`${slug}: ${String(text.length)} chars, ${String(Date.now() - started)}ms, title=${title.slice(0, 80)}`)
  } catch (error) {
    console.log(`${slug}: FAILED ${error instanceof Error ? error.message.slice(0, 120) : String(error)}`)
  }
}

await browser.close()
