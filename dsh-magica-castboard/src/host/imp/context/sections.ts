/**
 * Section-name constants for named context (these are the names shown in GUI context rows).
 *
 * Main session: `imp-<label>-persona` / `-protocol` / `-context-<id>`
 * Curator: `imp-curator-protocol` / `imp-curator-context` / `imp-curator-idle`
 *
 * @module dsh-magica-castboard/host/imp/context/sections
 */
export const CURATOR_PROTOCOL_SECTION = 'imp-curator-protocol'
export const CURATOR_CONTEXT_SECTION = 'imp-curator-context'
export const CURATOR_IDLE_SECTION = 'imp-curator-idle'

/** Persona / protocol names for the main session. */
export function personaSectionOf(label: string): string {
  return `imp-${label}-persona`
}

export function protocolSectionOf(label: string): string {
  return `imp-${label}-protocol`
}

/** Section name for replies kept by imp_response remember:true (re-injected after compaction). */
export function rememberedSectionOf(label: string): string {
  return `imp-${label}-context-remembered`
}

/** Section name for integration-plugin custom context. */
export function customContextSectionOf(label: string, id: string): string {
  return `imp-${label}-context-${id}`
}

/** Order convention: before 110 / persona 120 / protocol 130 / after 140. */
export const SECTION_ORDER = {
  before: 110,
  persona: 120,
  protocol: 130,
  after: 140,
} as const
