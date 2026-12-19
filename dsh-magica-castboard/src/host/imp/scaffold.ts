/**
 * Document templates (scaffold): shipped with the package, materialized once at startup, and
 * copied as the **content skeleton** when creating an assistant.
 *
 * Multi-process safety (docs §8.1.2):
 * - Compare content file by file; skip when identical;
 * - Different content is written atomically with `tmp + fsync + rename`;
 * - Extra files are not deleted (the user may have put things there); no lock needed — the same
 *   version writes the same content.
 *
 * `_template.md` and `.version` are template metadata: **not copied into the assistant directory**.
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

/** Template metadata files: not content, not copied into the assistant directory. */
export function isScaffoldMeta(name: string): boolean {
  return name === '.version' || name.startsWith('_') || name.endsWith('_template.md')
}

/** Recursively list all files under scaffold (relative paths, `/` separated). */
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
 * Sync the packaged `resources/scaffold` to `<root>/scaffold`.
 *
 * Returns how many were written, how many skipped, and the version. Returns `written:0` when
 * scaffold does not exist.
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
 * Copy the **content skeleton** from scaffold to the target directory: fill in missing files
 * only, never overwrite existing content. Returns which relative paths were copied (for logs
 * and `InitReport`).
 */
export function copyScaffoldContent(scaffoldRoot: string, targetDir: string): string[] {
  const copied: string[] = []
  for (const relativePath of listScaffoldFiles(scaffoldRoot)) {
    if (isScaffoldMeta(relativePath.split('/').pop() ?? '')) continue
    const source = join(scaffoldRoot, ...relativePath.split('/'))
    const destination = join(targetDir, ...relativePath.split('/'))
    if (readIfExists(destination) !== undefined) continue
    ensureDir(dirname(destination))
    // `persona/character.md` and `persona/person.md` belong to **this assistant**: create them empty.
    // Section headings and example comments in the template are writing guidance that belongs to
    // the template, not to the assistant's library — leaving them would make the settings page read
    // them back verbatim, and the user would have to delete the guidance before writing their own.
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
 * Write a custom channel's library-file templates to `<root>/scaffold/<channelId>/`.
 *
 * Registration happens at plugin startup, equivalent to "materialize after templates load";
 * content is compared file by file, so repeated registration writes nothing. Written files are
 * copied into `partner/<appId>/` by `copyScaffoldContent` when creating an assistant.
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
 * The channel's file listing under scaffold (relative to `scaffold/<channelId>/`, `/` separated).
 *
 * Distillation builds `<templates>` from this: it tells the model how many files are on disk
 * rather than guessing from `templatePathsOf`. Files the user added by hand also show up —
 * intentionally, so the model knows they exist.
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
