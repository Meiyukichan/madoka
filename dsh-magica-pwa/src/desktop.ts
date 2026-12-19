/**
 * Desktop exe copy logic (pure functions, easy to unit test).
 *
 * On load the host does one thing: if the desktop exe is missing, copy one from the plugin package's `build/`.
 * Copy failures are caught and logged by the caller; errors must never be thrown into the plugin fiber.
 * @module dsh-magica-pwa/desktop
 */
import { copyFileSync, existsSync, mkdirSync } from 'node:fs'
import { dirname, join } from 'node:path'

/** Desktop executable filename (matches Rust build.rs / build scripts). */
export const PWA_EXE_NAME = 'DeepSeek Harness Pwa.exe'

export type EnsureDesktopResult =
  | { status: 'exists'; targetPath: string }
  | { status: 'copied'; targetPath: string }
  | { status: 'missing-source'; sourcePath: string; targetPath: string }

/** Target path for the desktop exe. */
export function desktopExePath(home: string): string {
  return join(home, 'Desktop', PWA_EXE_NAME)
}

/** Path to the exe shipped inside the plugin package. */
export function bundledExePath(packageRoot: string): string {
  return join(packageRoot, 'build', PWA_EXE_NAME)
}

/**
 * Copy the exe from the plugin package when the desktop copy is missing; leave an existing file untouched.
 * Create the directory if needed; return `missing-source` when the source is missing (never throw).
 */
export function ensureDesktopExe(sourcePath: string, targetPath: string): EnsureDesktopResult {
  if (existsSync(targetPath)) return { status: 'exists', targetPath }
  if (!existsSync(sourcePath)) return { status: 'missing-source', sourcePath, targetPath }
  mkdirSync(dirname(targetPath), { recursive: true })
  copyFileSync(sourcePath, targetPath)
  return { status: 'copied', targetPath }
}
