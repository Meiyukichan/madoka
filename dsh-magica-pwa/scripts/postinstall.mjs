/**
 * Postinstall hook: copy the bundled desktop shell exe to the user's desktop (skip if it exists).
 *
 * - Same-named exe already on the desktop → keep the user's existing version without overwriting (after an upgrade, users can delete the old one and reinstall).
 * - Bundled exe not found (e.g. source-only install) → skip with a notice; not an install failure.
 * - Copy failed (permissions/in use) → warn only; the host plugin retries on load (src/index.ts).
 *
 * Contract: postinstall never exits with an error, so it cannot break `dsh plugin add` / `pnpm install`.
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
 * Copy `source` to the desktop (if no same-named file exists there yet). Returns a result description and never throws.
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

// Only run when executed directly (not when imported by tests).
const invoked = process.argv[1] ? resolve(process.argv[1]) : ''
if (invoked !== '' && invoked === resolve(fileURLToPath(import.meta.url))) {
  try {
    main()
  } catch (error) {
    console.warn(`[dsh-magica-pwa] postinstall 出错（已忽略）：${error instanceof Error ? error.message : String(error)}`)
  }
}
