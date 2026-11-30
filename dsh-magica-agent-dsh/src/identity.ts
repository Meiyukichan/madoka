/**
 * This agent's own identity.
 *
 * The canonical id is the package name; the alias is the short name callers may
 * use (`'dsh'`). Spellbook never lists agents — it only stores what every agent
 * plugin declares here.
 *
 * @module dsh-magica-agent-dsh/identity
 */
export const AGENT_ID = '@meiyukichan/dsh-magica-agent-dsh'
export const AGENT_ALIASES = ['dsh'] as const
