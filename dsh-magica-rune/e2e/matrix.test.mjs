/**
 * Saturation matrix: **every** tool goes through all four directions of
 * "global / workspace" × "disable / enable".
 *
 * Why this layer: single/group cases cover only one or two tools, while the plugin's core
 * invariant is "the two scopes act independently and do not pollute each other" — historically
 * there was a bug where "a workspace disabled a tool but it stayed in the model's tool list",
 * rooted in per-name handling and layer-ownership details. Here all 25 tools are run, and each
 * tool asserts four things:
 *
 *   1. Global disable → `tools.global.disabled` in the patch records it, and **both zones** show disabled
 *   2. Global enable → removed from the patch
 *   3. Workspace disable → `tools.workspaces[*].disabled` in the patch records it, and **global is unaffected**
 *   4. Workspace enable → removed from the patch
 *
 * Tools in DSH built-in categories prompt for confirmation on "global disable"; that is covered here too.
 */
import assert from 'node:assert/strict'
import { after, before, describe, it } from 'node:test'
import {
  chooseWorkspaceAt, confirmButton, ensureAbility, launchBrowser, newPage, openAbility, pill,
  readGlobalDisabled, readWorkspaceDisabled, settle, waitForConfirmGone,
  waitGlobalDisabled, waitWorkspaceDisabled,
} from './harness.mjs'

let browser
let page

before(async () => {
  browser = await launchBrowser()
  page = await newPage(browser)
  await openAbility(page, process.env.DSH_E2E_URL)
})

after(async () => {
  await browser?.close()
})

/** Read a pill's `data-state` directly (independent of text and language). */
const stateOf = async (zoneIndex, name) =>
  pill(page, zoneIndex, name).getAttribute('data-state')

/**
 * Wait until a pill's `data-state` reaches the expected value.
 *
 * Do not assert immediately after clicking: patch persistence and DOM rerender are separate
 * paths, and on 0.2.1 a write triggers a plugin remount; polling only succeeds after the new
 * instance renders (observed to converge within 0.4s). Asserting directly causes flaky failures.
 */
async function waitState(zoneIndex, name, expected, label, timeout = 8_000) {
  const deadline = Date.now() + timeout
  let last = '未读到'
  while (Date.now() < deadline) {
    last = await stateOf(zoneIndex, name).catch(() => 'MISSING')
    if (last === expected) return
    // Panel reclaimed (a known 0.2.1 flake) → reopen and wait until **both zones** render before re-reading
    if (last === 'MISSING') {
      const reopened = await ensureAbility(page, process.env.DSH_E2E_URL).catch(() => false)
      if (reopened) {
        await page.waitForFunction(
          () => document.querySelectorAll('.rune-zone').length >= 2
            && document.querySelectorAll('.rune-zone .rune-pill').length > 0,
          undefined,
          { timeout: 15_000 },
        ).catch(() => {})
      }
    }
    await new Promise(resolve => setTimeout(resolve, 150))
  }
  throw new Error(`${label}：期望 state=${expected}，实际 ${last}`)
}

/** Click once and handle any confirmation that appears. */
async function toggleWithConfirm(zoneIndex, name) {
  await pill(page, zoneIndex, name).click()
  if (await confirmButton(page).isVisible().catch(() => false)) {
    await confirmButton(page).click()
    await waitForConfirmGone(page)
  }
}

describe('全工具矩阵：全局 / 工作区 × 禁用 / 启用', () => {
  it('每个工具在四个方向上都不串台', async () => {
    await settle(page)
    await chooseWorkspaceAt(page, 0)
    await settle(page)

    const names = await page.locator('.rune-zone').nth(0).locator('.rune-pill').evaluateAll(
      nodes => nodes.map(node => node.getAttribute('data-name') ?? '').filter(name => name !== ''),
    )
    assert.ok(names.length >= 20, `工具数偏少（${names.length}），可能没有 live agent`)

    const passed = []
    for (const name of names) {
      // —— Global: disable ——
      await toggleWithConfirm(0, name)
      await waitGlobalDisabled(set => set.has(name), `${name} 全局禁用`)
      await waitState(0, name, 'disabled', `${name}：全局 zone 应显示 disabled`)
      await waitState(1, name, 'disabled', `${name}：工作区 zone 应继承 disabled`)

      // —— Global: enable ——
      await toggleWithConfirm(0, name)
      await waitGlobalDisabled(set => !set.has(name), `${name} 全局启用`)
      await waitState(0, name, 'enabled', `${name}：全局 zone 应回到 enabled`)

      // —— Workspace: disable (must not affect global) ——
      await toggleWithConfirm(1, name)
      await waitWorkspaceDisabled(set => set.has(name), `${name} 工作区禁用`)
      await waitState(1, name, 'disabled', `${name}：工作区 zone 应显示 disabled`)
      await waitState(0, name, 'enabled', `${name}：工作区禁用不得影响全局 zone`)
      assert.equal(
        readGlobalDisabled().includes(name), false,
        `${name}：工作区禁用不得写进 global.disabled`,
      )

      // —— Workspace: enable ——
      await toggleWithConfirm(1, name)
      await waitWorkspaceDisabled(set => !set.has(name), `${name} 工作区启用`)
      await waitState(1, name, 'enabled', `${name}：工作区 zone 应回到 enabled`)

      passed.push(name)
    }

    // Final self-check: after all runs the patch should be clean (no disabled entries left)
    assert.deepEqual(readGlobalDisabled(), [], '全局禁用列表应清空')
    const wsLeft = Object.values(readWorkspaceDisabled()).flat()
    assert.deepEqual(wsLeft, [], '工作区禁用列表应清空')
    console.log(`[matrix] 完成 ${passed.length} 个工具的 4 向切换：${passed.join(', ')}`)
  })
})
