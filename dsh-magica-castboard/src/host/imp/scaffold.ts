/**
 * 文档模板（scaffold）：随包发布、启动时落盘一次，建助手时复制**内容骨架**。
 *
 * 多进程安全（docs §8.1.2）：
 * - 逐文件比对内容，相同就跳过；
 * - 不同则 `tmp + fsync + rename` 原子写；
 * - 不删多余文件（用户可能往里放了东西），不需要锁——同一版本写的是同一内容。
 *
 * `_template.md` 与 `.version` 是模板元数据：**不复制进助手目录**。
 *
 * @module dsh-magica-castboard/host/imp/scaffold
 */
import { copyFileSync, readFileSync, readdirSync, statSync } from 'node:fs'
import { dirname, join, relative, sep } from 'node:path'

import { ensureDir, writeFileAtomic } from './storage/atomic.ts'

export interface ScaffoldSyncResult {
  readonly written: number
  readonly skipped: number
  readonly version: string
}

/** 模板元数据文件：不是内容，不复制进助手目录。 */
export function isScaffoldMeta(name: string): boolean {
  return name === '.version' || name.startsWith('_') || name.endsWith('_template.md')
}

/** 递归列出 scaffold 下所有文件（相对路径，`/` 分隔）。 */
export function listScaffoldFiles(scaffoldRoot: string): string[] {
  const out: string[] = []
  const walk = (dir: string): void => {
    let entries: string[]
    try {
      entries = readdirSync(dir)
    } catch {
      return
    }
    for (const name of entries) {
      const full = join(dir, name)
      let info
      try {
        info = statSync(full)
      } catch {
        continue
      }
      if (info.isDirectory()) walk(full)
      else if (info.isFile()) out.push(relative(scaffoldRoot, full).split(sep).join('/'))
    }
  }
  walk(scaffoldRoot)
  return out.sort()
}

/**
 * 把包内 `resources/scaffold` 同步到 `<root>/scaffold`。
 *
 * 返回写了几份、跳过了几份、版本号。scaffold 不存在时返回 `written:0`。
 */
export function syncScaffold(packageScaffoldDir: string, root: string, scaffoldRoot: string): ScaffoldSyncResult {
  const version = readVersion(packageScaffoldDir)
  let written = 0
  let skipped = 0
  for (const relativePath of listScaffoldFiles(packageScaffoldDir)) {
    let content: string
    try {
      content = readFileSync(join(packageScaffoldDir, relativePath), 'utf8')
    } catch {
      continue
    }
    const target = join(scaffoldRoot, ...relativePath.split('/'))
    if (readIfExists(target) === content) {
      skipped += 1
      continue
    }
    ensureDir(dirname(target))
    writeFileAtomic(target, content)
    written += 1
  }
  if (written > 0) {
    const versionFile = join(scaffoldRoot, '.version')
    if (readIfExists(versionFile)?.trim() !== version) writeFileAtomic(versionFile, `${version}\n`)
  }
  return { written, skipped, version }
}

/**
 * 从 scaffold 复制**内容骨架**到目标目录：只补缺失文件，绝不覆盖已有内容。
 * 返回复制了哪些相对路径（给日志与 `InitReport` 用）。
 */
export function copyScaffoldContent(scaffoldRoot: string, targetDir: string): string[] {
  const copied: string[] = []
  for (const relativePath of listScaffoldFiles(scaffoldRoot)) {
    if (isScaffoldMeta(relativePath.split('/').pop() ?? '')) continue
    const source = join(scaffoldRoot, ...relativePath.split('/'))
    const destination = join(targetDir, ...relativePath.split('/'))
    if (readIfExists(destination) !== undefined) continue
    ensureDir(dirname(destination))
    // `persona/character.md` 与 `persona/person.md` 是**这个助手自己**的：只建空文件。
    // 模板里的分节标题与示例注释是写作指引，属于模板不属于助手的库——留着会被设置页原样
    // 读出来，用户还得先删掉指引才能写自己的内容。
    if (relativePath === 'persona/character.md' || relativePath === 'persona/person.md') {
      writeFileAtomic(destination, '')
    } else {
      copyFileSync(source, destination)
    }
    copied.push(relativePath)
  }
  return copied
}

/**
 * 把自定义通道的库文件模板写到 `<root>/scaffold/<channelId>/`。
 *
 * 注册在插件启动时发生，与「模板加载后落盘」等价；逐文件比对内容，重复注册不产生写入。
 * 写下的文件会在建助手时由 `copyScaffoldContent` 复制进 `partner/<appId>/`。
 */
export function writeChannelTemplates(
  scaffoldRoot: string,
  channelId: string,
  templates: Readonly<Record<string, string>>,
): ScaffoldSyncResult {
  let written = 0
  let skipped = 0
  for (const [relativePath, content] of Object.entries(templates)) {
    const target = join(scaffoldRoot, channelId, ...relativePath.split('/'))
    if (readIfExists(target) === content) {
      skipped += 1
      continue
    }
    ensureDir(dirname(target))
    writeFileAtomic(target, content)
    written += 1
  }
  return { written, skipped, version: channelId }
}

/**
 * 该通道在 scaffold 下的文件清单（相对 `scaffold/<channelId>/`，`/` 分隔）。
 *
 * 蒸馏时据此生成 `<templates>`：落盘了几个文件就告诉模型几个，而不是按 `templatePathsOf` 猜。
 * 用户手工放进来的文件也会出现——这是有意的，模型应当知道它存在。
 */
export function listChannelFiles(scaffoldRoot: string, channelId: string): string[] {
  return listScaffoldFiles(join(scaffoldRoot, channelId))
}

function readVersion(scaffoldDir: string): string {
  try {
    return readFileSync(join(scaffoldDir, '.version'), 'utf8').trim() || '0'
  } catch {
    return '0'
  }
}

function readIfExists(file: string): string | undefined {
  try {
    return readFileSync(file, 'utf8')
  } catch {
    return undefined
  }
}
