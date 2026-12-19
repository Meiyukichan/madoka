/**
 * Desktop exe copy: copy when the target is missing, do not overwrite an existing target, and return missing-source when the source is missing.
 */
import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { ensureDesktopExe } from '../src/desktop.ts'

function tempDir(t: TestContext): string {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-pwa-desktop-'))
  t.after(() => { rmSync(dir, { recursive: true, force: true }) })
  return dir
}

test('桌面缺 exe 时复制，并自动创建 Desktop 目录', (t) => {
  const root = tempDir(t)
  const source = join(root, 'build', 'DeepSeek Harness Pwa.exe')
  mkdirSync(join(root, 'build'), { recursive: true })
  writeFileSync(source, 'fake-exe', 'utf8')
  const target = join(root, 'profile', 'Desktop', 'DeepSeek Harness Pwa.exe')

  assert.deepEqual(ensureDesktopExe(source, target), { status: 'copied', targetPath: target })
  assert.equal(readFileSync(target, 'utf8'), 'fake-exe')

  // Calling again after it exists does not overwrite.
  writeFileSync(target, 'newer-exe', 'utf8')
  assert.deepEqual(ensureDesktopExe(source, target), { status: 'exists', targetPath: target })
  assert.equal(readFileSync(target, 'utf8'), 'newer-exe')
})

test('源文件缺失时返回 missing-source，不创建目标', (t) => {
  const root = tempDir(t)
  const source = join(root, 'build', 'DeepSeek Harness Pwa.exe')
  const target = join(root, 'Desktop', 'DeepSeek Harness Pwa.exe')

  assert.deepEqual(ensureDesktopExe(source, target), { status: 'missing-source', sourcePath: source, targetPath: target })
  assert.equal(existsSync(target), false)
})
