import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { ensureDesktopExe, EXE_NAME } from '../scripts/postinstall.mjs'

function setup() {
  const root = mkdtempSync(join(tmpdir(), 'pwa-postinstall-'))
  const build = join(root, 'build')
  const desktop = join(root, 'Desktop')
  mkdirSync(build, { recursive: true })
  mkdirSync(desktop, { recursive: true })
  const source = join(build, EXE_NAME)
  writeFileSync(source, 'exe-bytes')
  return { root, source, desktop }
}

test('postinstall: 桌面没有 exe 时复制过去；已存在则跳过；源缺失则跳过', () => {
  const { root, source, desktop } = setup()
  try {
    const first = ensureDesktopExe({ source, desktopCandidates: [desktop] })
    assert.equal(first.action, 'copied')
    assert.equal(first.ok, true)
    assert.ok(existsSync(join(desktop, EXE_NAME)))

    const second = ensureDesktopExe({ source, desktopCandidates: [desktop] })
    assert.equal(second.action, 'skipped-exists')

    const missing = ensureDesktopExe({ source: join(root, 'missing.exe'), desktopCandidates: [desktop] })
    assert.equal(missing.action, 'skipped-nosource')
    assert.equal(missing.ok, true)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('postinstall: 写文件失败时返回 failed 而不抛错', () => {
  const { root, source } = setup()
  try {
    // The desktop target path points at an existing "file", so the copy must fail.
    const bogusDesktop = join(root, 'not-a-dir')
    writeFileSync(bogusDesktop, 'x')
    const result = ensureDesktopExe({ source, desktopCandidates: [bogusDesktop] })
    assert.equal(result.action, 'failed')
    assert.equal(result.ok, false)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
