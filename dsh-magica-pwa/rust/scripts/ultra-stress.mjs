#!/usr/bin/env node
// Ultra-brutal stress test (default 100 rounds): real clicks on title bar/menu/tabs + open tabs
// via address bar + refresh + downloads page +
// maximize toggle + theme IPC + history back/forward + window.open('') placeholder must not
// produce ghost tabs.
//
// Usage (build and start the shell first, and open the WebView2 remote debugging port):
//   $env:WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS = '--remote-debugging-port=9366'
//   & "$env:USERPROFILE\Desktop\DeepSeek Harness Pwa.exe" --url "http://127.0.0.1:3080/?token=..."
//   node rust/scripts/ultra-stress.mjs [rounds=100] [cdpPort=9366] [pagePort=3997]
//
// Notes:
// - Brings its own local test page server (127.0.0.1:pagePort, routes /p0../p9, /ha, /hb, /x);
//   if a usable service is already on the port, reuse it; only close our own server at the end.
// - Does not click "restart dsh web" and does not restart the dsh web host.
// - The theme phase only exercises the forced-theme IPC path (the DSH page is the theme source;
//   page polling corrects forced values);
//   correct theme toggling is covered by functional tests.
// - Finishes with tabs reduced to 1, without closing the app. Exit code 0 means all rounds passed.
// Requires: Node.js 18+ and Playwright (global install is fine; PWA_PLAYWRIGHT_MODULES can point to
// the module directory).
// Environment variables: PWA_CDP_PORT / PWA_PAGE_PORT / PWA_PLAYWRIGHT_MODULES.

import { createRequire } from 'node:module'
import http from 'node:http'

let chromium
try {
  ({ chromium } = createRequire(import.meta.url)('playwright'))
} catch {
  const modules = process.env.PWA_PLAYWRIGHT_MODULES || 'D:/project-tools/nodejs/node24/node_global/node_modules/'
  ;({ chromium } = createRequire(modules)('playwright'))
}

const ROUNDS = Number(process.argv[2] || 100)
const CDP_PORT = Number(process.argv[3] || process.env.PWA_CDP_PORT || 9366)
const PAGE_PORT = Number(process.argv[4] || process.env.PWA_PAGE_PORT || 3997)
const CDP = `http://127.0.0.1:${CDP_PORT}`
const PAGE = `http://127.0.0.1:${PAGE_PORT}`
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

// ── Local test page server ──────────────────────────────────────────────────
const titles = {}
for (let i = 0; i < 10; i++) titles[`/p${i}`] = `pwa-p${i}`
titles['/ha'] = 'pwa-ha'
titles['/hb'] = 'pwa-hb'
titles['/x'] = 'pwa-x'
let ownServer = null
async function ensurePageServer() {
  try {
    const r = await fetch(`${PAGE}/p0`)
    if (r.ok) {
      console.log(`[serve] 复用已有本地页面服务 ${PAGE}`)
      return
    }
  } catch {}
  ownServer = http.createServer((req, res) => {
    const title = titles[req.url]
    if (!title) {
      res.writeHead(404)
      res.end('not found')
      return
    }
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
    res.end(`<!doctype html><meta charset="utf-8"><title>${title}</title><body style="font:16px system-ui;padding:24px">${title}</body>`)
  })
  await new Promise((resolve, reject) => {
    ownServer.once('error', reject)
    ownServer.listen(PAGE_PORT, '127.0.0.1', resolve)
  })
  console.log(`[serve] 启动本地页面服务 ${PAGE}`)
}

// ── Connect to the shell's title bar page (CDP) ─────────────────────────────
try {
  const r = await fetch(`${CDP}/json/version`)
  if (!r.ok) throw new Error(`HTTP ${r.status}`)
} catch (error) {
  console.error(`无法连接 WebView2 调试端口 ${CDP}（${error.message}）。`)
  console.error('请以 WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS=--remote-debugging-port=<端口> 启动壳。')
  process.exit(2)
}
await ensurePageServer()

const browser = await chromium.connectOverCDP(CDP)
const ctx = browser.contexts()[0]
const chrome = ctx.pages().find((p) => p.url().endsWith('/chrome'))
if (!chrome) {
  console.error('找不到标题栏页面（/chrome），壳可能还没加载完或调试端口指向了别的页面。')
  await browser.close().catch(() => {})
  if (ownServer) await new Promise((resolve) => ownServer.close(resolve))
  process.exit(2)
}
chrome.setDefaultTimeout(8000)

const errors = []
const track = (p) => {
  p.on('pageerror', (e) => errors.push(`${p.url().slice(0, 60)}: ${e.message}`))
}
ctx.pages().forEach(track)
ctx.on('page', track)

const ipc = (m) => chrome.evaluate((x) => window.ipc.postMessage(x), m)
const tabCount = () => chrome.evaluate(() => document.querySelectorAll('#tabs .tab').length)
const tabLabels = () => chrome.evaluate(() => [...document.querySelectorAll('#tabs .tab .label')].map((e) => e.textContent))
const tabs = () => chrome.locator('#tabs .tab')
const waitFor = async (fn, timeout = 4000, step = 80) => {
  const t0 = Date.now()
  while (Date.now() - t0 < timeout) {
    if (await fn()) return true
    await sleep(step)
  }
  return false
}
const fails = []
const fail = (i, msg) => {
  fails.push(`round ${i}: ${msg}`)
  console.log(`FAIL [${i}] ${msg}`)
}
const closeExtras = async () => {
  for (let k = 0; k < 30; k++) {
    if ((await tabCount()) <= 1) break
    await chrome.evaluate("document.querySelectorAll('#tabs .tab .close')[document.querySelectorAll('#tabs .tab').length - 1].click()")
    await sleep(130)
  }
}

// Baseline: clear down to 1 tab
await closeExtras()
let t0 = Date.now()
for (let i = 0; i < ROUNDS; i++) {
  try {
    await ipc('log:STRESS_PING ' + i)
    // 1) Real click + open a new tab via the address bar
    const before = await tabCount()
    await chrome.click('#plus'); await sleep(90)
    const url = `${PAGE}/p${i % 10}`
    await chrome.fill('#address', url)
    await chrome.press('#address', 'Enter')
    await waitFor(async () => (await tabCount()) > before, 3000)
    await sleep(220)
    // 1b) Second round: open another new tab via the address bar (2 per round)
    const before2 = await tabCount()
    await chrome.click('#plus'); await sleep(70)
    await chrome.fill('#address', `${PAGE}/p${(i + 3) % 10}`)
    await chrome.press('#address', 'Enter')
    await waitFor(async () => (await tabCount()) > before2, 3000)
    await sleep(160)
    // 2) Refresh command (alternate reload / reload-all)
    await ipc(i % 3 === 0 ? 'reload-all' : 'reload'); await sleep(110)
    // 2b) Every 3 rounds, really click "Refresh menu → Refresh current page"
    if (i % 3 === 1) {
      await chrome.click('#refresh'); await sleep(60)
      await chrome.locator('#menu .mi', { hasText: '刷新当前页面' }).first().click(); await sleep(100)
    }
    // 3) Click every tab to switch
    let n = await tabCount()
    for (let k = n - 1; k >= 0; k--) {
      await tabs().nth(k).click({ position: { x: 18, y: 12 } }); await sleep(30)
    }
    // 4) Really click both dropdown menus open/closed
    await chrome.click('#more'); await sleep(60); await chrome.click('#more'); await sleep(60)
    await chrome.click('#refresh'); await sleep(60); await chrome.click('#refresh'); await sleep(60)
    // 5) Downloads page + reduce tab count
    await ipc('open-downloads'); await sleep(160)
    n = await tabCount()
    while (n > 3) {
      await tabs().nth(n - 1).locator('.close').click(); await sleep(85); n = await tabCount()
    }
    // 6) Maximize toggle
    await ipc('max'); await sleep(70); await ipc('max'); await sleep(70)
    // 7) Every 2 rounds exercise theme IPC (light→dark)
    if (i % 2 === 0) {
      await ipc('theme:light:#ffffff'); await sleep(80)
      await ipc('theme:dark:rgb(46, 52, 64)'); await sleep(80)
    }
    // 8) Every 4 rounds history navigation: /ha → /hb → back → forward
    if (i % 4 === 0) {
      await ipc(`open:${PAGE}/ha`); await sleep(280)
      const pg = ctx.pages().find((p) => p.url().endsWith('/ha'))
      if (pg) {
        await pg.evaluate((u) => { location.href = u }, `${PAGE}/hb`)
        if (!(await waitFor(async () => (await tabLabels()).includes('pwa-hb'), 3000))) fail(i, 'history: no pwa-hb')
        await ipc('back')
        if (!(await waitFor(async () => (await tabLabels()).includes('pwa-ha'), 3000))) fail(i, 'history: back failed')
        await ipc('forward')
        if (!(await waitFor(async () => (await tabLabels()).includes('pwa-hb'), 3000))) fail(i, 'history: forward failed')
      } else fail(i, 'history: page target not found')
      n = await tabCount()
      if (n > 1) { await tabs().nth(n - 1).locator('.close').click(); await sleep(90) }
    }
    // 9) Every 5 rounds: window.open('') placeholder must not create ghost tabs (the page cannot
    // get a window and tab count is unchanged)
    if (i % 5 === 1) {
      const pg = ctx.pages().find((p) => p.url().includes(`:${PAGE_PORT}/p`))
      if (pg) {
        const cntBefore = await tabCount()
        const w = await pg.evaluate(() => !!window.open('', '_blank'))
        await sleep(160)
        const cntAfter = await tabCount()
        if (w !== false || cntAfter !== cntBefore) fail(i, `window.open placeholder w=${w} tabs ${cntBefore}->${cntAfter}`)
      }
    }
    // 10) Every round check chrome responsiveness & exactly one active tab
    await chrome.evaluate(() => 1)
    const st = JSON.parse(await chrome.evaluate("JSON.stringify({n: document.querySelectorAll('#tabs .tab').length, active: document.querySelectorAll('#tabs .tab[aria-selected=\"true\"]').length})"))
    if (st.n < 1 || st.active !== 1) fail(i, `dom state n=${st.n} active=${st.active}`)
    if (i % 10 === 9) console.log(`round ${i + 1}/${ROUNDS} ok tabs=${await tabCount()} elapsed=${Math.round((Date.now() - t0) / 1000)}s`)
  } catch (e) {
    fail(i, String(e.message).split('\n')[0])
    try { await chrome.evaluate(() => 1) } catch (_) { fail(i, 'chrome unresponsive'); break }
  }
}

// rAF jank sampling (chrome page)
let jank = { max: 0, frames: 0 }
try {
  jank = await chrome.evaluate(() => new Promise((resolve) => {
    let last = performance.now(), max = 0, frames = 0
    const t0 = performance.now()
    const tick = (t) => {
      max = Math.max(max, t - last); last = t; frames++
      if (t - t0 < 1500) requestAnimationFrame(tick)
      else resolve({ max: Math.round(max), frames })
    }
    requestAnimationFrame(tick)
  }))
} catch (e) { fail(-1, 'raf: ' + e.message) }

// Wrap-up: clear down to 1 tab
await closeExtras()
const chromeErrs = errors.filter((e) => e.includes('/chrome'))
console.log(`jank max=${jank.max}ms frames=${jank.frames}`)
console.log(`js errors total=${errors.length} chrome=${chromeErrs.length} ${JSON.stringify(errors.slice(0, 3))}`)
console.log(`ULTRA RESULT rounds=${ROUNDS} fails=${fails.length} finalTabs=${await tabCount()}`)
if (fails.length) console.log('FAILED:', fails.slice(0, 10).join(' ; '))
await browser.close().catch(() => {})
if (ownServer) await new Promise((resolve) => ownServer.close(resolve))
process.exit(fails.length ? 1 : 0)
