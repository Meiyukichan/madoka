/**
 * 馆长每轮的 `imp_curator_context`：标准字段由 imp 写，通道只补 `channel_guidance`。
 *
 * 模板路径全部指向 `scaffold/`（不复制进助手目录）。
 *
 * @module dsh-magica-castboard/host/imp/curator/context
 */
import { escapeXml, escapeXmlAttr } from '../context/xml.ts'
import type { CuratorTarget } from './service.ts'

export interface CuratorTemplatePaths {
  /** scaffold 根的绝对路径。 */
  readonly scaffoldDir: string
}

/** 每个通道要给的模板文件（相对 scaffold 根 → 元素名）。 */
export function templatePathsOf(channel: string): Readonly<Record<string, string>> {
  switch (channel) {
    case 'memory':
      return {
        index: 'index.md',
        'new_topic': 'memory/topics/_template.md',
        'new_project': 'memory/projects/_template.md',
        'new_event': 'memory/events/_template.md',
      }
    case 'persona':
      return {
        character: 'persona/character.md',
        discipline: 'persona/discipline.md',
        goals: 'persona/goals.md',
        places: 'persona/places.md',
        'new_relationship': 'persona/relationships/_template.md',
      }
    case 'skill':
      return { skills: 'skills.json' }
    default:
      return { index: `${channel}/index.md` }
  }
}

export function buildCuratorContext(target: CuratorTarget, scaffoldRoot: string): string {
  const templates = templatePathsOf(target.channel)
  const templateXml = Object.entries(templates)
    .map(([tag, relative]) => `<${tag}>${escapeXml(joinPath(scaffoldRoot, relative))}</${tag}>`)
    .join('\n')

  return [
    '<imp_curator_context>',
    `<app_id>${escapeXml(target.appId)}</app_id>`,
    `<app_name>${escapeXml(target.appName)}</app_name>`,
    `<channel>${escapeXml(target.channel)}</channel>`,
    `<cwd>${escapeXml(target.cwd)}</cwd>`,
    `<batch_file>${escapeXml(target.batchFile)}</batch_file>`,
    `<writes>${escapeXml(target.writes.join(', '))}</writes>`,
    '<templates>',
    templateXml,
    '</templates>',
    `<channel_guidance>${escapeXml(target.guidance)}</channel_guidance>`,
    `<pending>${String(target.pending)}</pending>`,
    '</imp_curator_context>',
  ].join('\n')
}

/** 每轮指令：一句话，只定顺序与停止点。 */
export function curatorInstruction(channel: string): string {
  switch (channel) {
    case 'memory':
      return 'Write the documents under memory/ first, then rebuild index.md. Stop when both are done.'
    case 'persona':
      return 'Write the documents under persona/ only. Stop when done; do not touch index.md.'
    case 'skill':
      return 'Update skills.json only. Stop when done.'
    default:
      return 'Process the batch above for this channel. Stop when the target documents are written.'
  }
}

function joinPath(root: string, relative: string): string {
  const sep = root.includes('\\') ? '\\' : '/'
  const trimmed = root.replace(/[\\/]+$/, '')
  return `${trimmed}${sep}${relative.split('/').join(sep)}`
}

export { escapeXmlAttr }
