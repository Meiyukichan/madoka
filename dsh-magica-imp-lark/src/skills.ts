/**
 * 技能目录扫描：设置页没有会话/工作区 scope，`ctx.skills.list()` 只能看到全局层。
 * 这里补扫常见的技能根目录，把 `SKILL.md` 的 name/description 读出来，
 * 与注册表结果合并去重（注册表优先）。
 *
 * @module dsh-magica-imp-lark/skills
 */
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

export interface SkillInfo {
  readonly name: string
  readonly description: string
  readonly source: 'registry' | 'filesystem'
}

/** 解析 SKILL.md 顶部的 YAML frontmatter（只取 name / description）。 */
export function parseFrontmatter(text: string): { name?: string; description?: string } {
  if (!text.startsWith('---')) return {}
  const end = text.indexOf('\n---', 3)
  if (end < 0) return {}
  const block = text.slice(3, end)
  const result: { name?: string; description?: string } = {}
  for (const line of block.split(/\r?\n/)) {
    const match = /^([a-zA-Z][\w-]*):\s*(.*)$/.exec(line)
    if (match === null) continue
    const key = match[1]
    let value = match[2]?.trim() ?? ''
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1)
    }
    if (key === 'name' && value !== '') result.name = value
    if (key === 'description' && value !== '') result.description = value
  }
  return result
}

/** 找一个目录下所有 `<dir>/<skill>/SKILL.md`。 */
export function scanSkillDir(dir: string): SkillInfo[] {
  if (!existsSync(dir)) return []
  const out: SkillInfo[] = []
  let entries: string[]
  try {
    entries = readdirSync(dir)
  } catch {
    return []
  }
  for (const entry of entries) {
    const file = join(dir, entry, 'SKILL.md')
    if (!existsSync(file)) continue
    try {
      const parsed = parseFrontmatter(readFileSync(file, 'utf8'))
      out.push({
        name: parsed.name ?? entry,
        description: parsed.description ?? '',
        source: 'filesystem',
      })
    } catch {
      // 单个技能坏掉不影响整表
    }
  }
  return out
}

/** 常见技能根目录（项目 + 用户）。 */
export function skillRoots(cwd: string | undefined): string[] {
  const roots: string[] = []
  if (cwd !== undefined && cwd !== '') {
    roots.push(join(cwd, '.dsh', 'skills'), join(cwd, '.agents', 'skills'))
  }
  roots.push(
    join(homedir(), '.dsh', 'skills'),
    join(homedir(), '.agents', 'skills'),
  )
  return [...new Set(roots)]
}

export function scanSkills(cwd: string | undefined): SkillInfo[] {
  const seen = new Set<string>()
  const out: SkillInfo[] = []
  for (const root of skillRoots(cwd)) {
    for (const skill of scanSkillDir(root)) {
      if (seen.has(skill.name)) continue
      seen.add(skill.name)
      out.push(skill)
    }
  }
  return out
}

export function mergeSkills(registry: readonly SkillInfo[], filesystem: readonly SkillInfo[]): SkillInfo[] {
  const merged = new Map<string, SkillInfo>()
  for (const skill of registry) merged.set(skill.name, skill)
  for (const skill of filesystem) if (!merged.has(skill.name)) merged.set(skill.name, skill)
  return [...merged.values()].sort((a, b) => a.name.localeCompare(b.name))
}
