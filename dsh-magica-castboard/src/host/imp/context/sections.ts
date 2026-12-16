/**
 * 具名上下文的 section 名常量（GUI 上下文行显示的就是这些名字）。
 *
 * 主会话：`imp-<label>-persona` / `-protocol` / `-context-<id>`
 * 馆长：`imp-curator-protocol` / `imp-curator-context` / `imp-curator-idle`
 *
 * @module dsh-magica-castboard/host/imp/context/sections
 */
export const CURATOR_PROTOCOL_SECTION = 'imp-curator-protocol'
export const CURATOR_CONTEXT_SECTION = 'imp-curator-context'
export const CURATOR_IDLE_SECTION = 'imp-curator-idle'

/** 主会话的 persona / protocol 名。 */
export function personaSectionOf(label: string): string {
  return `imp-${label}-persona`
}

export function protocolSectionOf(label: string): string {
  return `imp-${label}-protocol`
}

/** 助手用 imp_response remember:true 留下的回复（压缩后重投）的 section 名。 */
export function rememberedSectionOf(label: string): string {
  return `imp-${label}-context-remembered`
}

/** 接入插件自定义上下文的 section 名。 */
export function customContextSectionOf(label: string, id: string): string {
  return `imp-${label}-context-${id}`
}

/** order 约定：before 110 / persona 120 / protocol 130 / after 140。 */
export const SECTION_ORDER = {
  before: 110,
  persona: 120,
  protocol: 130,
  after: 140,
} as const
