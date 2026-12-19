/**
 * Dev check: open the dev GUI with Playwright, click into the assistant channel session for the test assistant, and screenshot the first turn.
 *
 * Usage: node tools/shoot.mjs <baseUrlWithToken> [outDir]
 * Requires global playwright (installed on this machine).
 */
import { createRequire } from 'node:module'
const require = createRequire('D:/project-tools/nodejs/node24/node_global/node_modules/')
const { chromium } = require('playwright')
import { mkdirSync } from 'node:fs'

const base = process.argv[2]
if (base === undefined) {
  console.error('usage: node tools/shoot.mjs http://127.0.0.1:3085/?token=... [outDir]')
  process.exit(2)
}
const outDir = process.argv[3] ?? 'shots'
mkdirSync(outDir, { recursive: true })

const browser = await chromium.launch()
const page = await browser.newPage({ viewport: { width: 1440, height: 1400 } })
await page.goto(base, { waitUntil: 'networkidle' })
await page.screenshot({ path: `${outDir}/01-home.png` })

// Assistant name in the left workspace; click to open the session list
const assistant = page.getByRole('button', { name: /测1/ }).first()
if (await assistant.count()) {
  await assistant.click()
  await page.waitForTimeout(800)
  // Click again to expand (the list is collapsed)
  await assistant.click().catch(() => {})
  await page.waitForTimeout(1200)
  await page.screenshot({ path: `${outDir}/02-workspace.png` })
}

// Session item for the test assistant
const session = page.locator('text=/测1\\s*-/').first()
if (await session.count()) {
  await session.click()
  await page.waitForTimeout(2500)
  await page.screenshot({ path: `${outDir}/03-session.png`, fullPage: false })
}

console.log('shots written to', outDir)
await browser.close()
