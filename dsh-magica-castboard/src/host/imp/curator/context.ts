/**
 * The curator's per-turn `imp_curator_context`: imp writes the standard fields and the
 * channel only adds `channel_guidance`.
 *
 * Template paths all point into `scaffold/` (not copied into the assistant library).
 *
 * @module dsh-magica-castboard/host/imp/curator/context
 */
import { escapeXml, escapeXmlAttr, renderNode } from '../context/xml.ts'
import type { ImpXmlNode } from '../context/xml.ts'
import { isScaffoldMeta, listChannelFiles } from '../scaffold.ts'
import type { CuratorTarget } from './service.ts'

export interface CuratorTemplatePaths {
  /** Absolute path of the scaffold root. */
  readonly scaffoldDir: string
}

/** Template files each channel provides (path relative to the scaffold root → element name). */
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

/** The three built-in channels: template paths are fixed semantic names, unchanged since release. */
const BUILTIN_CHANNELS = new Set(['memory', 'persona', 'skill'])

/**
 * Template file → element name in `<templates>`, isomorphic to the built-in channels:
 *
 * - `index.md` → `index`
 * - `item/_template.md` → `new_item` (directory name singularized)
 * - `character.md` → `character`
 *
 * This naming is a **convention**: plugins name files accordingly and `<templates>` has the
 * same shape as `scaffold/memory/…`, so the model does not need to know the difference between
 * built-in and custom channels.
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

/** Content of `<templates>`. */
function templateXmlOf(channel: string, scaffoldRoot: string): string {
  const entries = BUILTIN_CHANNELS.has(channel)
    ? Object.entries(templatePathsOf(channel))
    : listChannelFiles(scaffoldRoot, channel)
      // Leading underscores mark templates or metadata: list `_template.md` (it is new_*), skip the rest.
      .filter(relative => {
        const base = relative.split('/').pop() ?? ''
        return base === '_template.md' || !isScaffoldMeta(base)
      })
      // The listing is relative to `scaffold/<channelId>/`; rejoin the scaffold root with the channel segment.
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

/** Per-turn instruction: one sentence defining only the order and stopping point. */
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
