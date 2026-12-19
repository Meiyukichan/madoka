/**
 * Host settings file: defaults / alias compatibility / merge-and-write / atomic write / field validation / paths.
 */
import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  pwaSettingsPath,
  readSettingsFile,
  serializeStoredSettings,
  SettingsValidationError,
  updateSettingsFile,
  validateSettingsPatch,
} from '../src/settings.ts'
import { normalizeStoredSettings, PWA_DEFAULT_SETTINGS } from '../src/shared.ts'

function tempDir(t: TestContext): string {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-pwa-settings-'))
  t.after(() => { rmSync(dir, { recursive: true, force: true }) })
  return dir
}

test('设置路径指向 ~/.dsh/storages/dsh-pwa/settings.json', () => {
  assert.equal(
    pwaSettingsPath('C:/Users/deep'),
    join('C:/Users/deep', '.dsh', 'storages', 'dsh-pwa', 'settings.json'),
  )
})

test('缺文件 / 坏 JSON 回落默认，不创建文件', (t) => {
  const dir = tempDir(t)
  const file = join(dir, 'settings.json')
  assert.deepEqual(readSettingsFile(file), PWA_DEFAULT_SETTINGS)
  assert.equal(readdirSync(dir).length, 0)

  writeFileSync(file, '{', 'utf8')
  assert.deepEqual(readSettingsFile(file), PWA_DEFAULT_SETTINGS)
})

test('读取 Rust 兼容别名，并从 launchCommand 推断端口', (t) => {
  const dir = tempDir(t)
  const file = join(dir, 'settings.json')
  writeFileSync(file, JSON.stringify({
    bar_height: 40,
    logo: 'C:/logos/whale.png',
    launchCommand: 'dsh web --port 3099 --no-open',
  }), 'utf8')

  assert.deepEqual(readSettingsFile(file), {
    barHeight: 40,
    port: 3099,
    logoLight: 'C:/logos/whale.png',
    logoDark: 'C:/logos/whale.png',
    launchCommand: 'dsh web --port 3099 --no-open',
  })

  writeFileSync(file, JSON.stringify({
    barHeight: 64,
    port: 4000,
    logo: { light: ' C:/l.png ', dark: '' },
    launchCommand: 'custom',
  }), 'utf8')
  assert.deepEqual(readSettingsFile(file), {
    barHeight: 64,
    port: 4000,
    logoLight: 'C:/l.png',
    logoDark: '',
    launchCommand: 'custom',
  })
})

test('非法/越界字段读回默认值；port 键存在时不回退 launchCommand', () => {
  assert.deepEqual(normalizeStoredSettings({
    barHeight: 99,
    port: 0,
    logo: { light: '  ', dark: 12 },
    launchCommand: 'dsh web --port 3099',
  }), {
    barHeight: 32,
    port: 3080,
    logoLight: '',
    logoDark: '',
    launchCommand: 'dsh web --port 3099',
  })

  // When the flat shape (HTTP GET) and aliases coexist, canonical keys take precedence.
  assert.deepEqual(normalizeStoredSettings({
    barHeight: 44,
    port: 5000,
    logoLight: 'C:/flat-light.png',
    logoDark: 'C:/flat-dark.png',
    launchCommand: 'dsh web --port 5000',
  }), {
    barHeight: 44,
    port: 5000,
    logoLight: 'C:/flat-light.png',
    logoDark: 'C:/flat-dark.png',
    launchCommand: 'dsh web --port 5000',
  })
})

test('POST 合并旧值并原子写规范结构，临时文件不残留', (t) => {
  const dir = tempDir(t)
  const file = join(dir, 'settings.json')
  writeFileSync(file, JSON.stringify({
    barHeight: 40,
    port: 4001,
    logo: { light: 'C:/l.png', dark: 'C:/d.png' },
    launchCommand: 'custom-command',
  }), 'utf8')

  const next = updateSettingsFile(file, { barHeight: 48, port: 5000 })
  assert.deepEqual(next, {
    barHeight: 48,
    port: 5000,
    logoLight: 'C:/l.png',
    logoDark: 'C:/d.png',
    launchCommand: 'custom-command',
  })

  const stored = JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>
  assert.deepEqual(stored, {
    barHeight: 48,
    port: 5000,
    logo: { light: 'C:/l.png', dark: 'C:/d.png' },
    launchCommand: 'custom-command',
  })
  assert.deepEqual(readdirSync(dir), ['settings.json'])
})

test('清空两个 Logo 后文件不再写 logo 键', (t) => {
  const dir = tempDir(t)
  const file = join(dir, 'settings.json')
  updateSettingsFile(file, { logoLight: 'C:/l.png', logoDark: 'C:/d.png', launchCommand: 'x' })
  assert.deepEqual(serializeStoredSettings({
    barHeight: 32, port: 3080, logoLight: 'C:/l.png', logoDark: '', launchCommand: '',
  }), {
    barHeight: 32,
    port: 3080,
    logo: { light: 'C:/l.png', dark: '' },
    launchCommand: '',
  })

  updateSettingsFile(file, { logoLight: '', logoDark: '' })
  const stored = JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>
  assert.equal(Object.prototype.hasOwnProperty.call(stored, 'logo'), false)
  assert.equal(stored.launchCommand, 'x')
})

test('字段校验拒绝非法值，失败时磁盘保持不变', (t) => {
  const dir = tempDir(t)
  const file = join(dir, 'settings.json')
  updateSettingsFile(file, { barHeight: 40, port: 4100 })
  const before = readFileSync(file, 'utf8')

  const invalidPatches: unknown[] = [
    null,
    [],
    'settings',
    { barHeight: 20 },
    { barHeight: 65 },
    { barHeight: '32' },
    { port: 0 },
    { port: 65536 },
    { port: 3080.5 },
    { port: '3080' },
    { logoLight: 1 },
    { logoDark: null },
    { launchCommand: false },
  ]
  for (const patch of invalidPatches) {
    assert.throws(() => updateSettingsFile(file, patch), SettingsValidationError, `patch ${JSON.stringify(patch)}`)
  }
  assert.equal(readFileSync(file, 'utf8'), before)

  assert.deepEqual(validateSettingsPatch({ barHeight: 21, port: 1, logoLight: '  C:/a.png ', launchCommand: '  ' }), {
    barHeight: 21,
    port: 1,
    logoLight: 'C:/a.png',
    launchCommand: '',
  })
})
