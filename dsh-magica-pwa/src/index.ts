/**
 * Host-side entry: self-healing desktop exe copy + settings HTTP route.
 *
 * The plugin name matches `name` in package.json (the loader uses it to locate the package).
 * Route registration failures are only logged and never kill the host; the client accesses `/pwa-desktop/settings` via same-origin fetch.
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

/** Plugin name (matches package.json's name). */
export const name = '@meiyukichan/dsh-magica-pwa'

/** The route requires the webServer service. */
export const inject = ['webServer'] as const

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** Ensure the desktop exe on load (synchronous cold-path I/O; all failures are logged, never thrown). */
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

/** Plugin entry (this package has no host config; the second parameter is kept to match the Cordis plugin signature). */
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
