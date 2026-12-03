/**
 * Dev 巡检：用 Playwright 打开 dev GUI，点进「测1」的助手频道会话，截图首轮轨迹。
 *
 * 用法: node tools/shoot.mjs <baseUrlWithToken> [outDir]
 * 需要全局 playwright（本机已装）。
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

// 左侧工作区里的助手名（测1 / DSH 助手），点开会话列表
const assistant = page.getByRole('button', { name: /测1/ }).first()
if (await assistant.count()) {
  await assistant.click()
  await page.waitForTimeout(800)
  // 再点一次展开（列表是折叠的）
  await assistant.click().catch(() => {})
  await page.waitForTimeout(1200)
  await page.screenshot({ path: `${outDir}/02-workspace.png` })
}

// 会话项（`测1 - xxx`）
const session = page.locator('text=/测1\\s*-/').first()
if (await session.count()) {
  await session.click()
  await page.waitForTimeout(2500)
  await page.screenshot({ path: `${outDir}/03-session.png`, fullPage: false })
}

console.log('shots written to', outDir)
await browser.close()
