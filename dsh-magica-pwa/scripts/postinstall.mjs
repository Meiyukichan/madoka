/**
 * 安装后钩子：把包内的桌面壳 exe 复制到用户桌面（已存在则跳过）。
 *
 * - 桌面已存在同名 exe → 保留用户现有版本，不覆盖（升级后用户自己删掉旧的再装即可）。
 * - 找不到包内 exe（例如只装了源码）→ 跳过并提示，不算安装失败。
 * - 复制失败（权限/占用）→ 只警告；宿主插件加载时（src/index.ts）还会再试一次。
 *
 * 约定：postinstall 绝不抛错退出，避免拖垮 `dsh plugin add` / `pnpm install`。
 * @module dsh-magica-pwa/scripts/postinstall
 */
import { copyFileSync, existsSync, mkdirSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

export const EXE_NAME = 'DeepSeek Harness Pwa.exe'

function desktopCandidates() {
  const home = process.env.USERPROFILE || homedir()
  const oneDrive = process.env.OneDrive || process.env.OneDriveConsumer || ''
  return [
    join(home, 'Desktop'),
    ...(oneDrive ? [join(oneDrive, 'Desktop')] : []),
  ]
}

/**
 * 把 `source` 复制到桌面（若桌面还没有同名文件）。返回结果描述，永不抛错。
 * @param {{ source: string, desktopCandidates?: string[] }} options
 * @returns {{ ok: boolean, action: 'copied' | 'skipped-exists' | 'skipped-nosource' | 'failed', path?: string, message: string }}
 */
export function ensureDesktopExe({ source, desktopCandidates: candidates = desktopCandidates() }) {
  if (!existsSync(source)) {
    return { ok: true, action: 'skipped-nosource', message: `未找到 ${source}` }
  }
  const desktop = candidates.find((dir) => existsSync(dir)) ?? candidates[0]
  const target = join(desktop, EXE_NAME)
  if (existsSync(target)) {
    return { ok: true, action: 'skipped-exists', path: target, message: `桌面已有 ${EXE_NAME}，跳过复制` }
  }
  try {
    mkdirSync(desktop, { recursive: true })
    copyFileSync(source, target)
    return { ok: true, action: 'copied', path: target, message: `已复制到桌面：${target}` }
  } catch (error) {
    return { ok: false, action: 'failed', message: `复制到桌面失败（${error.message}）；插件加载时会重试` }
  }
}

function main() {
  const here = dirname(fileURLToPath(import.meta.url))
  const source = join(here, '..', 'build', EXE_NAME)
  const result = ensureDesktopExe({ source })
  if (result.action === 'failed') console.warn(`[dsh-magica-pwa] ${result.message}`)
  else console.log(`[dsh-magica-pwa] ${result.message}`)
}

// 只在被直接执行时跑（被测试 import 时不跑）。
const invoked = process.argv[1] ? resolve(process.argv[1]) : ''
if (invoked !== '' && invoked === resolve(fileURLToPath(import.meta.url))) {
  try {
    main()
  } catch (error) {
    console.warn(`[dsh-magica-pwa] postinstall 出错（已忽略）：${error instanceof Error ? error.message : String(error)}`)
  }
}
