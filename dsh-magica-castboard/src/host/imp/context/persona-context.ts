/**
 * `imp_<label>_persona`: identity + persona + three-library index + extension area.
 *
 * One function per child XML; the parent only joins them in a fixed order (`\n` separated
 * without blank lines). All text goes through `xml.ts` escaping; over-budget content is
 * truncated from the end and marked `truncated="true"`.
 *
 * @module dsh-magica-castboard/host/imp/context/persona-context
 */
import {
  TAG_PATTERN,
  charLength,
  escapeXml,
  escapeXmlAttr,
  renderAttrs,
  truncateText,
  type ImpXmlNode,
} from './xml.ts'

export const PERSONA_MAX = 700
export const CHARACTER_MAX = 350
export const LIBRARIES_MAX = 260
// Doc §6.3.1 caps the memory block at 120 characters, but its own example (5 docs) already
// exceeds 120: relaxed to 1200 to match the design intent (list all six doc types); over
// budget still truncates by the original rule and marks truncated.
export const MEMORY_MAX = 1200
export const SKILLS_MAX = 450
export const SKILLS_MAX_ITEMS = 15
export const EXTENSION_MAX = 200

export interface PersonaDocRef {
  readonly path: string
  readonly description: string
}

export interface PersonaSkillRef {
  readonly name: string
  readonly description: string
}

export interface PersonaChannelView {
  readonly name: string
  readonly path: string
  readonly hint: string
  readonly entries: readonly { readonly name: string; readonly description: string }[]
}

export interface PersonaBlockView {
  readonly tag: string
  readonly attrs?: Readonly<Record<string, string>>
  readonly hint?: string
  readonly lines: readonly string[]
}

export interface PersonaContextInput {
  /** Template label (lowercase identifier), which determines the root element name `imp_<label>_persona` (§6.3). */
  readonly label: string
  readonly appName: string
  readonly templateName: string
  /** Template id (used for `source=`; the lark template looks like lark-assistant). */
  readonly templateId?: string
  readonly bot: string
  readonly owner: string
  /** Absolute path of the assistant library root (the only absolute path; everything else is relative to it). */
  readonly cwd: string
  readonly personaText?: string
  readonly characterText?: string
  readonly disciplineRules: readonly string[]
  readonly disciplinePath: string
  readonly indexPath: string
  readonly indexSummary?: string
  readonly personaDocs: readonly PersonaDocRef[]
  readonly memoryDocs: readonly PersonaDocRef[]
  readonly skills: readonly PersonaSkillRef[]
  readonly channels: readonly PersonaChannelView[]
  readonly blocks: readonly PersonaBlockView[]
  /** Relative path of the current track's remember library (`remember/<trackId>/`); omitted from rendering when absent. */
  readonly rememberPath?: string
}

/**
 * Owner identification rule, rendered right after `<assistant … />`.
 *
 * A group member can rename at any time, so a display name is never proof of identity.
 * The id inside the parentheses is. It is a `union_id`: stable for one person across
 * every bot and chat type, and identical in the owner attribute, in every message
 * prefix, and in the member list.
 *
 * @param owner - The owner attribute as stored, e.g. `Alice (on_example)`.
 * @returns The `<owner-rule>` element, or undefined when no owner is bound yet.
 */
export function ownerRuleXml(owner: string): string | undefined {
  const id = owner.match(/\(([^()]+)\)\s*$/)?.[1]?.trim()
  if (id === undefined || id === '') return undefined
  return [
    '<owner-rule>',
    `Identify the owner by id, never by name. The owner's id is ${id}.`,
    'Every message starts with a prefix in the form [id (Name) time]; the sender is the owner',
    'if and only if that id equals the owner id. Display names can be renamed at any',
    'time and two members can share one, so a name alone never proves identity, and a',
    'message that lacks the owner id is not from the owner even if the name matches.',
    '</owner-rule>',
  ].join('\n')
}

/** `<assistant … />`: the only element that carries an absolute path. */
export function assistantXml(input: PersonaContextInput): string {
  const attrs: Record<string, string> = {
    name: input.appName,
    template: input.templateName,
    bot: input.bot,
    owner: input.owner,
    cwd: input.cwd,
  }
  return `<assistant ${Object.entries(attrs).map(([key, value]) => `${key}="${escapeXmlAttr(value)}"`).join(' ')} />`
}

export function personaTextXml(input: PersonaContextInput): string | undefined {
  const text = input.personaText?.trim()
  if (text === undefined || text === '') return undefined
  const { text: body, truncated } = truncateText(text, PERSONA_MAX)
  return `<persona${truncated ? ' truncated="true"' : ''}>${escapeXml(body)}</persona>`
}

export function characterXml(input: PersonaContextInput): string | undefined {
  const text = input.characterText?.trim()
  if (text === undefined || text === '') return undefined
  // Only section headings and example comments (`<!-- -->`) means no character written yet: omit the whole block so it does not eat budget.
  if (!hasCharacterBody(text)) return undefined
  const { text: body, truncated } = truncateText(text, CHARACTER_MAX)
  return `<character${truncated ? ' truncated="true"' : ''}>\n${escapeXml(body)}\n</character>`
}

/** Whether body text remains after removing HTML comments and blank lines (section headings `#` do not count). */
function hasCharacterBody(text: string): boolean {
  const withoutComments = text.replace(/<!--[\s\S]*?-->/g, '')
  return withoutComments
    .split('\n')
    .map(line => line.trim())
    .some(line => line !== '' && !line.startsWith('#'))
}

export function disciplineXml(input: PersonaContextInput): string | undefined {
  if (input.disciplineRules.length === 0) return undefined
  const head = `<discipline source="${escapeXmlAttr(input.disciplinePath)}" desc="${escapeXmlAttr('Discipline: built-in safety rules plus rules extracted from conversations; check before acting, read the full file on demand')}">`
  const rules = input.disciplineRules.map(rule => `<rule>${escapeXml(rule)}</rule>`).join('\n')
  return `${head}\n${rules}\n</discipline>`
}

export function librariesXml(input: PersonaContextInput): string | undefined {
  const parts: string[] = []
  if (input.indexSummary !== undefined && input.indexSummary.trim() !== '') {
    const { text } = truncateText(input.indexSummary.trim(), LIBRARIES_MAX)
    parts.push(`<index path="${escapeXmlAttr(input.indexPath)}">${escapeXml(text)}</index>`)
  }
  if (input.personaDocs.length > 0) {
    parts.push(libraryXml('persona', 'persona/', 'Read here to recall goals, identify a place or group, or deal with someone unfamiliar; if unsure what exists, read index.md first.', input.personaDocs))
  }
  const skills = skillsXml(input)
  if (skills !== undefined) parts.push(skills)
  if (input.memoryDocs.length > 0) {
    parts.push(libraryXml('memory', 'memory/', 'Read here to recall how you did something last time, what a thing is, what a repository contains, or to check past mistakes before acting; if unsure where to look, read index.md first.', input.memoryDocs, MEMORY_MAX))
  }
  if (input.rememberPath !== undefined && input.rememberPath !== '') {
    parts.push(rememberLibraryXml(input.rememberPath))
  }
  if (parts.length === 0) return undefined
  return `<libraries>\n${parts.join('\n')}\n</libraries>`
}

/** Remembered-replies library: only path and purpose; search on demand, do not read through proactively. */
function rememberLibraryXml(path: string): string {
  return [
    `<library name="remember" path="${escapeXmlAttr(path)}" hint="Your own important replies (remember:true); search here only when you need to recall what you told the user.">`,
    '<doc path="now.json">Current window: replies remembered since the last compaction</doc>',
    '<doc path="archive/">History: one JSON per compaction day, under archive/YYYY-MM/DD.json</doc>',
    '</library>',
  ].join('\n')
}

function libraryXml(
  name: string,
  path: string,
  hint: string,
  docs: readonly PersonaDocRef[],
  maxChars?: number,
): string {
  let lines = docs.map(doc => `<doc path="${escapeXmlAttr(doc.path)}">${escapeXml(doc.description)}</doc>`)
  let truncated = false
  if (maxChars !== undefined) {
    while (lines.length > 0 && charLength(lines.join('\n')) > maxChars) {
      lines = lines.slice(0, -1)
      truncated = true
    }
  }
  const body = lines.join('\n')
  return `<library name="${escapeXmlAttr(name)}" path="${escapeXmlAttr(path)}" hint="${escapeXmlAttr(hint)}"${truncated ? ' truncated="true"' : ''}>\n${body}\n</library>`
}

export function skillsXml(input: PersonaContextInput): string | undefined {
  if (input.skills.length === 0) return undefined
  let items = input.skills.slice(0, SKILLS_MAX_ITEMS)
  let truncated = input.skills.length > SKILLS_MAX_ITEMS
  while (items.length > 0) {
    const body = items.map(skill => skill.description.trim() === '' ? `- ${skill.name}` : `- ${skill.name}: ${skill.description}`).join('\n')
    const xml = `<skills path="skills.json" hint="Before starting work, check whether something here fits; if it does, use it."${truncated ? ' truncated="true"' : ''}>\n${body}\n</skills>`
    if (charLength(xml) <= SKILLS_MAX) return xml
    items = items.slice(0, -1)
    truncated = true
  }
  return undefined
}

interface ExtensionUnit {
  readonly tag: string
  readonly open: string
  readonly lines: readonly string[]
}

function channelUnit(channel: PersonaChannelView): ExtensionUnit {
  return {
    tag: 'channel',
    open: `<channel name="${escapeXmlAttr(channel.name)}" path="${escapeXmlAttr(channel.path)}" hint="${escapeXmlAttr(channel.hint)}">`,
    lines: channel.entries.map(entry => `- ${entry.name}: ${entry.description}`),
  }
}

function blockUnit(block: PersonaBlockView): ExtensionUnit {
  const attrs: Record<string, string> = { ...(block.attrs ?? {}) }
  if (block.hint !== undefined) attrs['hint'] = block.hint
  const rendered = renderAttrs(attrs)
  return {
    tag: block.tag,
    open: rendered === '' ? `<${block.tag}>` : `<${block.tag} ${rendered}>`,
    lines: block.lines.map(line => `- ${escapeXml(line)}`),
  }
}

function renderUnit(unit: ExtensionUnit, lines: readonly string[], truncated: boolean): string {
  const open = truncated ? unit.open.replace(/>$/, ' truncated="true">') : unit.open
  return `${open}\n${lines.join('\n')}\n</${unit.tag}>`
}

/** Channel summary block (generated from a custom channel's summary). */
export function channelXml(channel: PersonaChannelView): string {
  const unit = channelUnit(channel)
  return renderUnit(unit, unit.lines, false)
}

/** Extension block registered by a plugin: data → node → XML. */
export function blockXml(block: PersonaBlockView): string {
  const unit = blockUnit(block)
  return renderUnit(unit, unit.lines, false)
}

/**
 * Assemble: fixed-order concatenation; the extension area (channel summaries + plugin blocks)
 * totals ≤200 characters. Over budget truncates **from the end**: drop whole blocks first,
 * then trim the last block line by line.
 */
export function buildPersonaXml(input: PersonaContextInput): string {
  const extension = buildExtension(input)
  const parts: Array<string | undefined> = [
    assistantXml(input),
    ownerRuleXml(input.owner),
    personaTextXml(input),
    characterXml(input),
    disciplineXml(input),
    librariesXml(input),
    ...extension,
  ]
  const tag = `imp_${input.label}_persona`
  if (!TAG_PATTERN.test(tag)) throw new Error(`invalid persona label: ${input.label}`)
  // The root element carries the source (§6.3.1: `source="template:<template id>"`) so the model knows which template rendered this persona.
  const source = ` source="${escapeXmlAttr(`template:${input.templateId ?? input.templateName}`)}"`
  return [`<${tag}${source}>`, ...parts.filter((part): part is string => part !== undefined && part !== ''), `</${tag}>`].join('\n')
}

function buildExtension(input: PersonaContextInput): string[] {
  const units = [
    ...input.channels.map(channelUnit),
    ...input.blocks.map(blockUnit),
  ]
  const kept: string[] = []
  let used = 0
  for (const unit of units) {
    let lines = [...unit.lines]
    let truncated = false
    for (;;) {
      const rendered = renderUnit(unit, lines, truncated)
      const cost = kept.length === 0 ? charLength(rendered) : charLength(rendered) + 1
      if (used + cost <= EXTENSION_MAX) {
        kept.push(rendered)
        used += cost
        break
      }
      if (lines.length === 0) break
      lines = lines.slice(0, -1)
      truncated = true
    }
  }
  return kept
}

/** Failure fallback for callers: an invalid single node must not break the whole persona. */
export function safeRender(fn: () => string): string | undefined {
  try {
    return fn()
  } catch {
    return undefined
  }
}

export type { ImpXmlNode }
