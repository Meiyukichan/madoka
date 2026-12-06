/**
 * 馆长每轮的 `imp_curator_context`：标准字段由 imp 写，通道只补 `channel_guidance`。
 *
 * 模板路径全部指向 `scaffold/`（不复制进助手目录）。
 *
 * @module dsh-magica-castboard/host/imp/curator/context
 */
import { escapeXml, escapeXmlAttr, renderNode } from '../context/xml.ts'
import type { ImpXmlNode } from '../context/xml.ts'
import { isScaffoldMeta, listChannelFiles } from '../scaffold.ts'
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

/** 内置三通道：模板路径是固定的语义名，与历史上线时一字不变。 */
const BUILTIN_CHANNELS = new Set(['memory', 'persona', 'skill'])

/**
 * 模板文件 → `<templates>` 里的元素名，与内置通道同构：
 *
 * - `index.md` → `index`
 * - `item/_template.md` → `new_item`（目录名单数化）
 * - `character.md` → `character`
 *
 * 这套命名是**约定**：插件按它给文件起名，`<templates>` 就能和 `scaffold/memory/…` 长成同一个形状，
 * 模型不需要知道「内置通道」和「自定义通道」有什么区别。
 */
export function templateTagOf(relativePath: string): string {
  const parts = relativePath.split('/')
  const base = parts[parts.length - 1] ?? ''
  if (base === '_template.md' && parts.length >= 2) {
    const dir = parts[parts.length - 2] ?? ''
    return `new_${singular(dir)}`
  }
  return base.replace(/\.[^.]+$/, '').replace(/[^a-zA-Z0-9_]/g, '_').toLowerCase()
}

function singular(word: string): string {
  return word.endsWith('s') && word.length > 1 ? word.slice(0, -1) : word
}

/** `<templates>` 的内容。 */
function templateXmlOf(channel: string, scaffoldRoot: string): string {
  const entries = BUILTIN_CHANNELS.has(channel)
    ? Object.entries(templatePathsOf(channel))
    : listChannelFiles(scaffoldRoot, channel)
      // 下划线开头的是模板或元数据：`_template.md` 要列（它就是 new_*），其余不列。
      .filter(relative => {
        const base = relative.split('/').pop() ?? ''
        return base === '_template.md' || !isScaffoldMeta(base)
      })
      // 清单是相对 `scaffold/<channelId>/` 的，拼回 scaffold 根时要补上通道这一层。
      .map(relative => [templateTagOf(relative), `${channel}/${relative}`] as const)
  return entries
    .map(([tag, relative]) => `<${tag}>${escapeXml(joinPath(scaffoldRoot, relative))}</${tag}>`)
    .join('\n')
}

export function buildCuratorContext(
  target: CuratorTarget,
  scaffoldRoot: string,
  extraBlocks: readonly ImpXmlNode[] = [],
): string {
  return [
    '<imp_curator_context>',
    `<app_id>${escapeXml(target.appId)}</app_id>`,
    `<app_name>${escapeXml(target.appName)}</app_name>`,
    `<channel>${escapeXml(target.channel)}</channel>`,
    `<cwd>${escapeXml(target.cwd)}</cwd>`,
    `<batch_file>${escapeXml(target.batchFile)}</batch_file>`,
    `<writes>${escapeXml(target.writes.join(', '))}</writes>`,
    '<templates>',
    templateXmlOf(target.channel, scaffoldRoot),
    '</templates>',
    ...extraBlocks.map(node => renderNode(node)),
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
