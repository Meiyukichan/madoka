/**
 * 桌面 exe 的复制逻辑（纯函数，便于单测）。
 *
 * 宿主加载时只做一件事：桌面缺 exe 就从插件包内 `build/` 补一份。
 * 复制失败由调用方 catch 并记日志，绝不把错误抛出到插件 fiber。
 * @module dsh-magica-pwa/desktop
 */
import { copyFileSync, existsSync, mkdirSync } from 'node:fs'
import { dirname, join } from 'node:path'

/** 桌面快捷方式文件名（与 Rust build.rs / 构建脚本一致）。 */
export const PWA_EXE_NAME = 'DeepSeek Harness Pwa.exe'

export type EnsureDesktopResult =
  | { status: 'exists'; targetPath: string }
  | { status: 'copied'; targetPath: string }
  | { status: 'missing-source'; sourcePath: string; targetPath: string }

/** 桌面 exe 的目标路径。 */
export function desktopExePath(home: string): string {
  return join(home, 'Desktop', PWA_EXE_NAME)
}

/** 插件包内随包发布的 exe 路径。 */
export function bundledExePath(packageRoot: string): string {
  return join(packageRoot, 'build', PWA_EXE_NAME)
}

/**
 * 桌面缺失时从插件包复制 exe；桌面已有文件则保持不动。
 * 目录不存在时自动创建；源文件缺失返回 `missing-source`（不抛错）。
 */
export function ensureDesktopExe(sourcePath: string, targetPath: string): EnsureDesktopResult {
  if (existsSync(targetPath)) return { status: 'exists', targetPath }
  if (!existsSync(sourcePath)) return { status: 'missing-source', sourcePath, targetPath }
  mkdirSync(dirname(targetPath), { recursive: true })
  copyFileSync(sourcePath, targetPath)
  return { status: 'copied', targetPath }
}
