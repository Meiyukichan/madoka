/**
 * E2E environment wrapper: find Chromium, start/reuse a dev instance, open the "Ability management"
 * page, and read/write the issue list.
 *
 * Design notes:
 * - Browser: prefer `DSH_E2E_CHROMIUM`, then the copy registered by playwright, finally scan
 *   `%LOCALAPPDATA%/ms-playwright/chromium-*` (this machine caches 1234 while playwright 1.61 wants
 *   1228, so an explicit `executablePath` is required; otherwise launch asks for `playwright install`).
 * - Server: reuse directly when `DSH_E2E_URL` is set (an instance the developer started), otherwise
 *   spawn `dsh --profile <profile> --port <port> --no-open` and grep the `?token=` line from stdout.
 * - Isolation: E2E really modifies `profiles/<profile>/cordis.patch.yml`. `snapshotPatch()` takes a
 *   snapshot and `restorePatch()` writes it back verbatim; each spec calls it in `after()`, leaving no dirty config.
 * @module dsh-magica-rune/e2e/harness
 */

import { spawn, spawnSync } from 'node:child_process'
import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { chromium } from 'playwright'

export const PROFILE = process.env.DSH_E2E_PROFILE ?? 'dev'
export const PORT = process.env.DSH_E2E_PORT ?? '3082'
export const DSH_HOME = process.env.DSH_HOME ?? join(homedir(), '.dsh')
export const PATCH_PATH = join(DSH_HOME, 'profiles', PROFILE, 'cordis.patch.yml')

const STARTUP_TIMEOUT_MS = 120_000
const WAIT = Number(process.env.DSH_E2E_WAIT ?? 15_000)

/** Find the Chromium executable. */
export function resolveChromium() {
  const override = process.env.DSH_E2E_CHROMIUM
  if (override !== undefined) {
    if (!existsSync(override)) throw new Error(`DSH_E2E_CHROMIUM 不存在: ${override}`)
    return override
  }
  try {
    const bundled = chromium.executablePath()
    if (typeof bundled === 'string' && existsSync(bundled)) return bundled
  } catch { /* playwright has not downloaded a browser: keep scanning the cache */ }

  const root = process.platform === 'win32'
    ? join(process.env.LOCALAPPDATA ?? '', 'ms-playwright')
    : join(homedir(), '.cache', 'ms-playwright')
  if (!existsSync(root)) throw new Error(`找不到 ms-playwright 目录: ${root}`)
  const relative = process.platform === 'win32'
    ? ['chrome-win64', 'chrome.exe']
    : ['chrome-linux', 'chrome']
  const candidates = readdirSync(root)
    .filter(name => name.startsWith('chromium-') && !name.includes('headless'))
    .sort((a, b) => Number(b.split('-')[1] ?? 0) - Number(a.split('-')[1] ?? 0))
    .map(name => join(root, name, ...relative))
    .filter(path => existsSync(path))
  if (candidates.length === 0) throw new Error(`ms-playwright 下没有可用的 chromium: ${root}`)
  return candidates[0]
}

/** Probe whether a port is free. */
function probePort(port) {
  return new Promise(resolve => {
    const server = createServer()
    server.once('error', () => resolve(false))
    server.once('listening', () => server.close(() => resolve(true)))
    server.listen(port, '127.0.0.1')
  })
}

/** Find a free port starting at `PORT` (so an orphaned instance from a previous kill does not hold it). */
export async function pickFreePort(start = Number(PORT)) {
  for (let port = start; port < start + 20; port++) if (await probePort(port)) return String(port)
  throw new Error(`找不到空闲端口（${String(start)}-${String(start + 20)}）`)
}

/**
 * Start a dev instance and wait for the token line; reuse directly if `DSH_E2E_URL` is set.
 *
 * ⚠️ On Windows `dsh` is a shim and must be launched through a shell; `child.kill()` only kills
 * cmd, while the real node grandchild keeps holding the port (observed: orphaned instances made
 * the next E2E run all red). So stop with `taskkill /T` to end the whole process tree, and register
 * an `exit` fallback.
 */
export async function startServer() {
  if (process.env.DSH_E2E_URL !== undefined) {
    return { url: process.env.DSH_E2E_URL, port: new URL(process.env.DSH_E2E_URL).port, stop: async () => {} }
  }
  // The port can be pinned via `DSH_E2E_PORT`: the dev profile's storage lease is "single writer",
  // so a second instance on the same profile becomes read-only (`/diagnostics` writable:false,
  // disk writes 403); changing ports does not help then, but a fixed port makes it easy to check
  // which process is running.
  const port = process.env.DSH_E2E_PORT ?? await pickFreePort()
  const child = spawn('dsh', ['--profile', PROFILE, '--port', port, '--no-open'], {
    cwd: process.cwd(),
    stdio: ['ignore', 'pipe', 'pipe'],
    shell: process.platform === 'win32',
  })

  const killTree = () => {
    if (child.exitCode !== null || child.pid === undefined) return
    if (process.platform === 'win32') {
      spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore' })
    } else {
      child.kill('SIGKILL')
    }
  }
  // Fallback: take the server down even if the test process is Ctrl-C'd or exits abnormally
  process.once('exit', killTree)

  const stop = async () => {
    killTree()
    await new Promise(resolve => setTimeout(resolve, 600))
  }

  const url = await new Promise((resolve, reject) => {
    let output = ''
    let stderr = ''
    const timer = setTimeout(() => {
      reject(new Error(`等待 dsh 启动超时（${STARTUP_TIMEOUT_MS}ms，端口 ${port}）\nstdout:\n${output}\nstderr:\n${stderr}`))
    }, STARTUP_TIMEOUT_MS)
    const onData = chunk => {
      output += String(chunk)
      const matched = /(http:\/\/[^\s]*\?token=[\w-]+)/.exec(output)
      if (matched === null) return
      clearTimeout(timer)
      resolve(matched[1])
    }
    child.stdout.on('data', onData)
    child.stderr.on('data', chunk => { stderr += String(chunk) })
    child.once('exit', code => {
      clearTimeout(timer)
      reject(new Error(`dsh 提前退出（code=${String(code)}，端口 ${port}）\nstdout:\n${output}\nstderr:\n${stderr}`))
    })
    child.once('error', error => { clearTimeout(timer); reject(error) })
  }).catch(async error => { await stop(); throw error })

  return { url, port, stop }
}

/** Browser + a 1600×1000, DPR=2 context (only DPR=2 reveals the 0.5px hairline). */
export async function launchBrowser() {
  return chromium.launch({
    headless: true,
    executablePath: resolveChromium(),
    args: process.platform === 'win32' ? ['--disable-gpu'] : [],
  })
}

export async function newPage(browser) {
  const context = await browser.newContext({
    viewport: { width: 1600, height: 1000 },
    deviceScaleFactor: 2,
    // Pin light mode: ui-theme follows the system's prefers-color-scheme, while the style
    // assertions are written against light-mode token values. Without pinning, switching the OS to
    // dark turns the whole batch of color assertions red (hit once).
    colorScheme: 'light',
    reducedMotion: 'reduce',
  })
  const page = await context.newPage()
  // Always print page-side errors to stdout: silent failures are the biggest debugging obstacle
  page.on('console', message => {
    const kind = message.type()
    if (kind === 'error' || kind === 'warning') console.log('[page:' + kind + '] ' + message.text().slice(0, 300))
  })
  page.on('pageerror', error => console.log('[page:throw] ' + String(error).slice(0, 300)))
  await page.setDefaultTimeout(WAIT)
  return page
}

// ── Issue list (profile patch) snapshot ─────────────────────────────

export function snapshotPatch() {
  const original = existsSync(PATCH_PATH) ? readFileSync(PATCH_PATH, 'utf8') : undefined
  return () => {
    if (original === undefined) return
    writeFileSync(PATCH_PATH, original, 'utf8')
  }
}

/** settings namespace = the patch row's `id` (same as `ABILITY_NS` in `src/namespace.ts`). */
const ABILITY_ID = 'dsh-magica-rune'

/**
 * Take the **last** `id: <ABILITY_ID>` row in the profile patch.
 *
 * Why the last: the loader uses "later rows win". Multiple rows for the same id can really happen
 * (e.g. after a package rename, the config editor appends a row with the new `name` and leaves the
 * old row above). Reading the first row yields the old row's empty values, producing a false
 * failure like "UI says disabled, patch says []" (hit before).
 */
function abilityRow() {
  const text = readFileSync(PATCH_PATH, 'utf8')
  const pattern = new RegExp(`^- id:\\s*${ABILITY_ID}\\s*$`, 'm')
  const rows = text.split(/\n(?=- )/).filter(row => pattern.test(row))
  return rows.length === 0 ? '' : rows[rows.length - 1]
}

/**
 * Minimal YAML-subset walk: follow `path` by indentation and return the **string list** under that node.
 * Only handles shapes this patch produces (nested maps + string arrays); no YAML dependency.
 */
function listAt(rowText, path) {
  const stack = []
  // eslint-disable-next-line no-useless-escape
  let target = null
  let found = null
  for (const raw of rowText.split(/\r?\n/)) {
    const body = raw.trim()
    if (body === '' || body.startsWith('#')) continue
    const indent = raw.length - raw.trimStart().length
    if (target !== null) {
      if (indent > target.indent) {
        const item = /^-\s*(.+)$/.exec(body)
        if (item !== null) {
          target.items.push(item[1].trim().replace(/^['"]|['"]$/g, ''))
          continue
        }
      }
      target = null
    }
    if (body.startsWith('- ') || !body.endsWith(':')) continue
    while (stack.length > 0 && stack[stack.length - 1].indent >= indent) stack.pop()
    stack.push({ indent, key: body.slice(0, -1).trim() })
    const current = stack.map(entry => entry.key)
    const isTarget = current.length === path.length && current.every((key, index) => key === path[index])
    // Note: keep a separate reference to the matched object — `target` is cleared on the next
    // sibling key, so returning `target.items` directly yields an empty array (hit before; symptom:
    // "written but unreadable").
    if (isTarget) {
      target = { indent, items: [] }
      found = target
    }
  }
  return found?.items ?? []
}

/** Walk to the **child keys** of a map node (e.g. all workspaceIds under `tools.workspaces`). */
function keysAt(rowText, path) {
  const stack = []
  let keys = []
  for (const raw of rowText.split(/\r?\n/)) {
    const body = raw.trim()
    if (body === '' || body.startsWith('#') || body.startsWith('- ')) continue
    if (!body.endsWith(':')) continue
    const indent = raw.length - raw.trimStart().length
    while (stack.length > 0 && stack[stack.length - 1].indent >= indent) stack.pop()
    const parent = stack.map(entry => entry.key)
    stack.push({ indent, key: body.slice(0, -1).trim() })
    if (parent.length === path.length && parent.every((key, index) => key === path[index])) {
      keys.push(body.slice(0, -1).trim())
    }
  }
  return keys
}

/** Effective `tools.global.disabled` list. */
export function readGlobalDisabled() {
  // Note the path includes the top-level config: (row structure: id / name / config → tools → global → disabled)
  return listAt(abilityRow(), ['config', 'tools', 'global', 'disabled'])
}

/** Effective `disabled` list per workspace: `{ [workspaceId]: string[] }`. */
export function readWorkspaceDisabled() {
  const row = abilityRow()
  const result = {}
  for (const id of keysAt(row, ['config', 'tools', 'workspaces'])) {
    result[id] = listAt(row, ['config', 'tools', 'workspaces', id, 'disabled'])
  }
  return result
}

// ── Page operations ─────────────────────────────────────────────────

/** Wait for the shell to be ready, dismiss the "preview notes", then click settings. */
/**
 * Open the settings panel.
 *
 * The entry point changed in 0.2.1: 0.2.0 had a "Settings" button at the bottom of the sidebar;
 * from 0.2.1-rc.5 it moved into the **account menu** (account menu → Settings, shortcut
 * `Ctrl+Alt+,`), and there is no direct "Settings" button on the page anymore. Both paths are kept
 * so the same tests can run on both versions.
 */
export async function openSettings(page, url) {
  await page.goto(url, { waitUntil: 'domcontentloaded' })
  await page.getByText('新会话', { exact: false }).first().waitFor({ state: 'visible' })
  // On first launch the "preview notes" overlay a mask; without dismissing it every later click is blocked
  const intro = page.getByRole('button', { name: '继续', exact: true })
  if (await intro.count()) await intro.first().click()
  await page.waitForTimeout(200)

  const direct = page.locator('button', { hasText: '设置' })
  if ((await direct.count()) > 0) {
    // 0.2.0 path
    await direct.nth((await direct.count()) - 1).click()
  } else {
    // 0.2.1 path: account menu → Settings
    const account = page.locator('[aria-label="账号菜单"]').first()
    await account.click()
    await page.getByRole('menuitem', { name: /设置/ }).first().click()
  }
  await page.waitForSelector('[role="dialog"]', { timeout: WAIT })
}

/**
 * Enter "Ability management" and wait until the content is ready.
 *
 * Retrying is necessary: when the dev instance has just started (or `lib/` was just rebuilt), the
 * client HMR-reloads once and the panel unmounts — the symptom is "it disappears right after
 * opening". Converge here by "reopen whenever the panel is absent".
 */
export async function openAbility(page, url) {
  for (let attempt = 0; attempt < 4; attempt++) {
    // Readiness is judged by "pills exist": the section container already exists in the loading
    // state, so waiting on it races.
    if ((await page.locator('.rune-pill').count()) > 0) {
      // Wait one more beat for the dropdown's data-empty / text to settle (one catalog request feeds both zones)
      await page.waitForTimeout(150)
      return
    }
    if (!(await page.locator('[role="dialog"]').count())) {
      // The 0.2.0 and 0.2.1 entry points differ (sidebar button / account menu); delegate to openSettings
      await openSettings(page, url)
    }
    // Wait for the nav item itself before clicking: if the dialog is open but nav has not rendered, waiting for pills just wastes the timeout
    const nav = page.locator('[role="dialog"] nav button', { hasText: '能力管理' })
    const appeared = await nav.first().waitFor({ state: 'visible', timeout: 5_000 })
      .then(() => true).catch(() => false)
    if (appeared) await nav.first().click()
    await page.waitForSelector('.rune-pill', { timeout: 8_000 }).catch(() => {})
  }
  throw new Error('能力管理页始终没有就绪')
}

/**
 * Ensure the "Ability management" page is still there.
 *
 * There is a known 0.2.1 flake: **after a config write the settings panel occasionally vanishes
 * entirely** (plugin remounted / panel reclaimed), so later assertions get MISSING. This "reopen
 * when absent" keeps tests unaffected by the flake; it does not mask plugin behavior (whether the
 * write took effect is still asserted via the patch).
 *
 * @returns Whether it was reopened
 */
export async function ensureAbility(page, url) {
  if ((await page.locator('.rune-pill').count()) > 0) return false
  await openAbility(page, url)
  return true
}

export const zone = (page, index) => page.locator('.rune-zone').nth(index)

/** The pill named `name` in a zone (located exactly by the component's `data-name`, independent of text). */
export const pill = (page, index, name) =>
  zone(page, index).locator(`.rune-pill[data-name="${name}"]`)

/** Names of all pills in a zone. */
export async function pillNames(page, index = 0) {
  return zone(page, index).locator('.rune-pill-name').allTextContents()
}

export async function zoneCounts(page) {
  return page.locator('.rune-zone-count').allTextContents()
}

export async function groupTitles(page, index = 0) {
  return zone(page, index).locator('.rune-group-title').allTextContents()
}

/** Group batch checkbox (located by `data-category`, language-independent). */
export const groupBatch = (page, category, index = 0) =>
  zone(page, index).locator(`.rune-group[data-category="${category}"] .rune-batch-toggle input`)

/** Category id order of the groups in a zone. */
export async function groupCategories(page, index = 0) {
  return zone(page, index).locator('.rune-group').evaluateAll(
    nodes => nodes.map(node => node.getAttribute('data-category') ?? ''),
  )
}

/** Open the workspace dropdown and select by **index** (independent of text, avoiding noise like counts in labels). */
export async function chooseWorkspaceAt(page, index = 0) {
  await page.locator('.rune-select').first().click()
  const items = page.locator('[role="menu"] [role^="menuitem"]')
  await items.first().waitFor({ state: 'visible' })
  const label = (await items.nth(index).textContent())?.trim() ?? ''
  await items.nth(index).click()
  // Wait until the trigger shows the selection (it shows the placeholder when nothing is selected)
  await page.waitForFunction(expected => {
    const select = document.querySelector('.rune-select')
    return select !== null && select.textContent.trim().startsWith(expected)
  }, label)
  return label
}

/**
 * Fallback: close leftover confirmation dialogs and dropdown overlays so one test's dialog does
 * not block everything after it.
 *
 * ⚠️ Do not target `[aria-modal="true"]` — **the settings panel itself is a modal**, and pressing
 * Escape on it closes the whole page (hit before: every later test timed out). So this only
 * recognizes our own confirmation button and `[role="menu"]`.
 */
export async function settle(page) {
  const cancel = cancelButton(page)
  if ((await cancel.isVisible().catch(() => false))) await cancel.click().catch(() => {})
  if ((await page.locator('[role="menu"]').count()) > 0) await page.keyboard.press('Escape')
  await page.waitForTimeout(100)
}

/**
 * Anchor the confirmation dialog on the "disable button" rather than on the dialog element.
 *
 * Two traps (both hit before):
 * 1. After the dialog closes, `.last()` degrades to **the settings panel itself**, so
 *    `waitFor({state:'hidden'})` never resolves;
 * 2. `filter({ has: getByRole(...) })` visibility polling misses the moment the dialog mounts/unmounts.
 *
 * So: interact via `confirmButton()`, and wait for open/close by this **button**'s visibility.
 */
export function confirmButton(page) {
  // Use the component's data hook rather than getByRole: the confirmation dialog is nested inside
  // the settings panel (another aria-modal), and the accessibility tree is intermittently
  // unsearchable in nested-modal scenarios, causing waitFor to time out.
  return page.locator('[data-rune-confirm]')
}

/** Cancel button (same dialog). */
export function cancelButton(page) {
  return page.locator('[data-rune-cancel]')
}

/** Wait for the confirmation dialog to appear and return its dialog element (for reading text). */
export async function waitForConfirm(page) {
  const button = confirmButton(page)
  await button.waitFor({ state: 'visible' })
  return page.locator('[role="dialog"][aria-modal="true"]').last()
}

/** Wait for the confirmation dialog to close (button gone means closed). */
export async function waitForConfirmGone(page) {
  await confirmButton(page).waitFor({ state: 'hidden' })
}

/**
 * Switch a tool to "disabled" in the global zone.
 *
 * Note: the current tool set is **entirely in dsh native categories**, so a click always prompts
 * for confirmation (that is the behavior under test); this uniformly uses the
 * "click → confirm if prompted" path.
 */
export async function disableTool(page, name) {
  await pill(page, 0, name).click()
  const button = confirmButton(page)
  if (await button.isVisible().catch(() => false)) {
    await button.click()
    // Must wait until it is really gone: clicks during the exit animation land on the mask and look like "nothing happened".
    await waitForConfirmGone(page)
  }
}

/** Switch a tool back to "enabled" in the global zone (clicking a disabled pill does not prompt). */
export async function enableTool(page, name) {
  await pill(page, 0, name).click()
}

/** Search box: the Input primitive's className is on the outer wrapper; the real input element is its child input. */
export const searchInput = page => page.locator('.rune-search-input input').first()
/**
 * Ensure the instance has **at least one live agent**.
 *
 * In 0.2, tools are registered per session (agent): `tools.schemas()`'s global view is empty with
 * no sessions (observed: a fresh dev instance has 0 catalog tools, and one message makes it 26).
 * The ability management page renders pills/groups from the tool catalog — with no session it only
 * shows "no tool configuration yet" and every wait for `.rune-pill` times out.
 *
 * So the E2E run sends one message up front to create the agent; it does not wait for the model's
 * reply (the agent is created at send time).
 */
export async function ensureLiveAgent(url, text = '你好', attempts = 3) {
  const browser = await launchBrowser()
  const page = await newPage(browser)
  for (let attempt = 1; attempt <= attempts; attempt++) {
    await page.goto(url, { waitUntil: 'domcontentloaded' })
    await page.getByText('新会话', { exact: false }).first().waitFor({ state: 'visible' })
    const intro = page.getByRole('button', { name: '继续' })
    if (await intro.count()) await intro.first().click()
    const box = page.locator('[role="textbox"]').first()
    await box.waitFor({ state: 'visible' })
    await box.click()
    await page.keyboard.type(text)
    await page.keyboard.press('Enter')
    // Poll instead of a fixed wait: the session actually starting (tool registration completing) takes a few to a dozen seconds.
    await page.waitForTimeout(1200)
    // Use "the catalog has tools" as the criterion for a real agent: it is 0 when the request
    // fails or nothing is registered, so a fixed wait would produce a false positive ("looks
    // created but is not").
    let tools = 0
    for (let tick = 0; tick < 50 && tools === 0; tick++) {
      tools = await page.evaluate(async () => {
        const body = await (await fetch('/rune-ability/catalog', { credentials: 'same-origin' })).json()
        return Array.isArray(body.tools) ? body.tools.length : 0
      })
      if (tools === 0) await page.waitForTimeout(500)
    }
    if (tools > 0) {
      // Critical: **keep the browser open**. Observed that closing the page disposes the agent,
      // the tool registrations disappear with it (catalog back to 0), and later specs still get no pills.
      return { close: () => browser.close(), tools }
    }
  }
  await browser.close()
  throw new Error('无法建立 live agent：能力目录始终为空（工具按会话注册，没有会话就没有工具）')
}
/** Poll until the "global disabled set" matches; return the last array read. */
export async function waitGlobalDisabled(predicate, label, timeout = 8_000) {
  const deadline = Date.now() + timeout
  let last = []
  while (Date.now() < deadline) {
    last = readGlobalDisabled()
    if (predicate(new Set(last))) return last
    await new Promise(resolve => setTimeout(resolve, 120))
  }
  throw new Error(`${label}：patch 里是 ${JSON.stringify(last)}`)
}

/** Poll until the "union of all workspace disabled sets" matches. */
export async function waitWorkspaceDisabled(predicate, label, timeout = 8_000) {
  const deadline = Date.now() + timeout
  let last = []
  while (Date.now() < deadline) {
    last = Object.values(readWorkspaceDisabled()).flat()
    if (predicate(new Set(last))) return last
    await new Promise(resolve => setTimeout(resolve, 120))
  }
  throw new Error(`${label}：patch 里是 ${JSON.stringify(last)}`)
}