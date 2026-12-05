/**
 * 从助手库里读 persona 需要的材料，拼成 `PersonaContextInput`。
 *
 * 只读：persona 由蒸馏写、`person.md` 由人写；这里不做任何写入。
 *
 * @module dsh-magica-castboard/host/imp/context/persona-source
 */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

import type { ImpAppView } from '../apps/schema.ts'
import type { PersonaContextInput, PersonaDocRef, PersonaSkillRef } from './persona-context.ts'

export interface PersonaSourceOptions {
  readonly app: ImpAppView
  readonly templateLabel: string
  readonly templateName: string
  /** 模板 id（源文档的 `source="template:<id>"` 用它；缺省回落到模板名）。 */
  readonly templateId?: string
  /** 纪律文件里的可读规则（由调用方解析；缺省无）。 */
  readonly disciplineRules?: readonly string[]
}

/** 三库的文档清单：路径相对助手根，描述是给模型看的"这里有什么"。 */
export const PERSONA_DOCS: readonly PersonaDocRef[] = [
  { path: 'goals.md', description: 'Goals: active / recently completed / stalled / abandoned' },
  { path: 'places.md', description: 'Places: workspaces, machines, and groups you visit often' },
  { path: 'relationships/', description: 'Relationships: one file per person or assistant' },
]

export const MEMORY_DOCS: readonly PersonaDocRef[] = [
  { path: 'events/', description: 'Events: last 90 days, year-month/day.md — what was done, outcome, key points, follow-ups' },
  { path: 'topics/', description: 'Knowledge pages: one file per topic — conclusions, reasons, open questions' },
  { path: 'projects/', description: 'Project pages: per repository or machine — environment, commands, caveats, history' },
  { path: 'lessons.md', description: 'Methods: how to do this kind of work, grouped by trigger' },
  { path: 'errors.md', description: 'Mistakes: what went wrong, why, and how to avoid it' },
  { path: 'archive/', description: 'Archive: monthly summaries of older events' },
]

const INDEX_SUMMARY = 'Index of all memory: last 7 days, open questions, knowledge pages, project pages, methods, archive (rebuilt by distillation, may lag — trust the files over the index). Read it first when unsure where to look.'

export function loadPersonaContext(options: PersonaSourceOptions): PersonaContextInput {
  const dir = options.app.libraryDir
  return {
    label: options.templateLabel,
    appName: options.app.name,
    templateName: options.templateName,
    ...(options.templateId === undefined ? {} : { templateId: options.templateId }),
    bot: options.app.account.bot,
    owner: options.app.account.owner,
    cwd: dir.replace(/\\/g, '/'),
    personaText: readText(join(dir, 'persona', 'person.md')),
    characterText: readText(join(dir, 'persona', 'character.md')),
    disciplineRules: options.disciplineRules ?? [],
    // 统一用正斜杠：XML 里反斜杠容易被当成转义，模型复制路径时也更稳。
    disciplinePath: 'persona/discipline.md',
    indexPath: 'index.md',
    indexSummary: INDEX_SUMMARY,
    personaDocs: PERSONA_DOCS,
    memoryDocs: MEMORY_DOCS,
    skills: readSkills(join(dir, 'skills.json')),
    channels: [],
    blocks: [],
  }
}

/** 去掉 HTML 注释并压缩多余空行：注释是给 curator 看的说明，不占 persona 预算。 */
export function stripComments(text: string): string {
  return text
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
}

function readText(file: string): string | undefined {
  try {
    const text = stripComments(readFileSync(file, 'utf8'))
    return text === '' ? undefined : text
  } catch {
    return undefined
  }
}

/** `skills.json` 是 `{ name, description }` 数组；坏文件当作没有技能。 */
export function readSkills(file: string): readonly PersonaSkillRef[] {
  let parsed: unknown
  try {
    parsed = JSON.parse(readFileSync(file, 'utf8'))
  } catch {
    return []
  }
  if (!Array.isArray(parsed)) return []
  const out: PersonaSkillRef[] = []
  for (const item of parsed) {
    if (typeof item !== 'object' || item === null) continue
    const name = (item as Record<string, unknown>)['name']
    const description = (item as Record<string, unknown>)['description']
    if (typeof name !== 'string' || name.trim() === '') continue
    out.push({ name: name.trim(), description: typeof description === 'string' ? description.trim() : '' })
  }
  return out
}

/** 从 `discipline.md` 里取内置段的三条（`## Built-in` 之后、空行之前）。 */
export function readDisciplineRules(file: string): readonly string[] {
  const text = readText(file)
  if (text === undefined) return []
  const rules: string[] = []
  let inBuiltin = false
  for (const line of text.split(/\r?\n/)) {
    if (line.startsWith('## ')) {
      inBuiltin = line.toLowerCase().includes('built-in')
      continue
    }
    if (!inBuiltin) continue
    const match = /^-\s+(.*)$/.exec(line.trim())
    if (match !== null && match[1] !== undefined && match[1].trim() !== '') rules.push(match[1].trim())
  }
  return rules
}
