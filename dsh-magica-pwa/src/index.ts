/**
 * host 半侧入口：桌面 exe 自愈复制 + 设置 HTTP 路由。
 *
 * 插件名与 package.json 的 `name` 一致（loader 据此定位包）。
 * 路由注册失败只记日志，不抛死宿主；客户端用同源 fetch 访问 `/pwa-desktop/settings`。
 * @module dsh-magica-pwa
 */
import { fileURLToPath } from 'node:url'

import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-host-webserver'

import { bundledExePath, desktopExePath, ensureDesktopExe } from './desktop.ts'
import { eventLog } from './log.ts'
import { createPwaSettingsHandler } from './route.ts'
import { pwaSettingsPath, userHomePath } from './settings.ts'
import { PWA_ROUTE } from './shared.ts'

/** 插件名（与 package.json 的 name 一致）。 */
export const name = '@meiyukichan/dsh-magica-pwa'

/** 路由需要 webServer 服务。 */
export const inject = ['webServer'] as const

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** 加载时补齐桌面 exe（同步冷路径 I/O；所有失败只记录，不抛）。 */
function installDesktopExe(): void {
  try {
    const packageRoot = fileURLToPath(new URL('..', import.meta.url))
    const source = bundledExePath(packageRoot)
    const target = desktopExePath(userHomePath())
    const result = ensureDesktopExe(source, target)
    if (result.status === 'copied') eventLog('info', 'desktop-exe-copied', result.targetPath)
    else if (result.status === 'missing-source') eventLog('warn', 'desktop-exe-source-missing', result.sourcePath)
  } catch (error) {
    eventLog('warn', 'desktop-exe-copy-failed', errorText(error))
  }
}

/** 插件入口（本包没有宿主配置项；保留第二个参数以匹配 Cordis 插件签名）。 */
export function apply(ctx: Context, _config: unknown = undefined): void {
  installDesktopExe()

  try {
    const handler = createPwaSettingsHandler(pwaSettingsPath())
    ctx.effect(
      () => ctx.webServer.register({ kind: 'exact', path: PWA_ROUTE, handler }),
      'dsh-magica-pwa: settings route',
    )
    eventLog('info', 'settings-route-registered', PWA_ROUTE)
  } catch (error) {
    eventLog('error', 'settings-route-register-failed', errorText(error))
  }
}
