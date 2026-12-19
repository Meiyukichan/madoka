/**
 * Categorization / grouping / colors (pure functions, copied from docs/raw/a.md §6, unit-testable).
 *
 * Name source: the tool interface only gives `{ name, description }`, with **no category field**,
 * so categories are inferred purely from names. Skills use a hyphen-prefix rule.
 * @module dsh-magica-rune/client/categorize
 */

/**
 * Fixed categories and their display order (dynamic categories come before them, sorted alphabetically).
 *
 * Three dsh native categories were added relative to raw: `web` / `workflow` / `plugin`.
 * raw is dsh-minecraft, which puts web_search/web_fetch/workflow in `builtinDisabled`, so they
 * only ever land in `builtin`; rune does not cut native capabilities by default (builtinDisabled
 * is empty), so each needs its own home, or they would be misclassified as dynamic categories
 * (Web / Workflow).
 */
export const FIXED_CATS: readonly string[] = [
  'plugin-other', 'mcp', 'web', 'plugin', 'workflow',
  'file', 'shell', 'image', 'agent', 'job', 'goal', 'ralph', 'cordis', 'misc', 'builtin',
]

/**
 * dsh native categories: dots use warn orange uniformly, and disabling requires confirmation.
 *
 * This answers "is every built-in tool the same color": **yes** — raw §6.3's `catColor` returns
 * `--dsw-alias-state-warn-primary` for all of DSH_BUILTIN_CATS; color does not distinguish
 * subcategories (that is the group name + position), only signals "this is a dsh original".
 */
export const DSH_BUILTIN_CATS: ReadonlySet<string> = new Set<string>([
  'web', 'plugin', 'workflow', 'file', 'shell', 'image', 'agent',
  'job', 'goal', 'ralph', 'cordis', 'misc', 'builtin',
])

const FILE_TOOLS = ['read', 'write', 'edit', 'glob', 'grep']
const SHELL_TOOLS = ['pwsh', 'bash']
const IMAGE_TOOLS = ['read_image', 'describe_image']
const AGENT_TOOLS = [
  'list_agents', 'subagent', 'subagent_fork', 'named_subagent', 'send_message', 'interrupt_agent',
]
const MISC_TOOLS = ['ask_user_question', 'skill', 'todo_write', 'exit_plan_mode', 'present']
const WEB_TOOLS = ['web_search', 'web_fetch']
const WORKFLOW_TOOLS = ['workflow']
const PLUGIN_TOOLS = ['plugin_manager']

/** Tool name → category. */
export function categorizeTool(name: string, builtin: readonly string[]): string {
  if (builtin.includes(name)) return 'builtin'
  if (FILE_TOOLS.includes(name)) return 'file'
  if (SHELL_TOOLS.includes(name)) return 'shell'
  if (IMAGE_TOOLS.includes(name)) return 'image'
  if (AGENT_TOOLS.includes(name)) return 'agent'
  if (WEB_TOOLS.includes(name)) return 'web'
  if (WORKFLOW_TOOLS.includes(name)) return 'workflow'
  if (PLUGIN_TOOLS.includes(name)) return 'plugin'
  if (name.startsWith('job_')) return 'job'
  if (['create_goal', 'get_goal', 'update_goal'].includes(name)) return 'goal'
  if (name === 'ralph') return 'ralph'
  if (name.startsWith('cordis_')) return 'cordis'
  if (MISC_TOOLS.includes(name)) return 'misc'
  if (name.startsWith('mcp__')) return 'mcp'
  const cut = name.indexOf('_')
  if (cut > 0) return capitalize(name.slice(0, cut))
  return 'plugin-other'
}

/** Skill name → category: hyphen prefix (`gc-brainstorming → Gc`). */
export function categorizeSkill(name: string): string {
  const cut = name.indexOf('-')
  if (cut > 0) return capitalize(name.slice(0, cut))
  return capitalize(name)
}

function capitalize(value: string): string {
  if (value === '') return 'misc'
  return value.charAt(0).toUpperCase() + value.slice(1)
}

/** Category dot palette (item 5 is 0.2's brand blue instead of raw's brand-primary). */
const CAT_PALETTE: readonly string[] = [
  'var(--dsw-alias-state-business-primary)',
  'var(--dsw-alias-state-warn-primary)',
  'var(--dsw-alias-state-success-primary)',
  'var(--dsw-alias-state-error-primary)',
  'var(--dsw-alias-state-business-primary)',
  'var(--dsw-alias-label-caption)',
]

/** Category → dot color (stable across renders of the same category). */
export function catColor(category: string): string {
  if (DSH_BUILTIN_CATS.has(category)) return 'var(--dsw-alias-state-warn-primary)'
  if (category === 'mcp') return 'var(--dsw-alias-state-business-primary)'
  if (category === 'plugin-other') return 'var(--dsw-alias-label-tertiary)'
  let hash = 0
  for (const character of category) hash = (hash * 31 + character.charCodeAt(0)) & 0xffff
  return CAT_PALETTE[hash % CAT_PALETTE.length] ?? CAT_PALETTE[0]!
}

/** One row (tool or skill). */
export interface CategorizedRow {
  name: string
  description: string
  category: string
}

/** One group: category id + rows in the group (rows still carry their original category, for display/debug only). */
export interface RowGroup {
  category: string
  rows: CategorizedRow[]
}

/**
 * Aggregate + sort:
 * 1. Dynamic categories (not in `FIXED_CATS`) with fewer than 2 rows merge into `plugin-other`
 *    (skills merge into `misc`)
 * 2. Dynamic categories come first (alphabetical), the rest follow `FIXED_CATS` order
 *
 * Note the returned group **carries its own category**: merged rows keep their original
 * `row.category`, so callers must never use `rows[0].category` as the group label.
 */
export function groupRows(rows: readonly CategorizedRow[], mode: 'tools' | 'skills'): RowGroup[] {
  const bucket = new Map<string, CategorizedRow[]>()
  for (const row of rows) {
    const list = bucket.get(row.category)
    if (list === undefined) bucket.set(row.category, [row])
    else list.push(row)
  }
  const mergeTarget = mode === 'tools' ? 'plugin-other' : 'misc'
  for (const [category, list] of [...bucket]) {
    if (FIXED_CATS.includes(category)) continue
    if (list.length >= 2) continue
    bucket.delete(category)
    const target = bucket.get(mergeTarget)
    if (target === undefined) bucket.set(mergeTarget, [...list])
    else target.push(...list)
  }
  const dynamic = [...bucket.keys()].filter(category => !FIXED_CATS.includes(category)).sort()
  const fixed = FIXED_CATS.filter(category => bucket.has(category))
  return [...dynamic, ...fixed].map(category => ({
    category,
    rows: [...(bucket.get(category) ?? [])].sort((a, b) => a.name.localeCompare(b.name)),
  }))
}

/** In-group count `N/M` and "are all enabled". */
export function groupCount(states: readonly ('enabled' | 'disabled' | 'builtin')[]): {
  enabled: number
  total: number
  allEnabled: boolean
  someEnabled: boolean
} {
  let enabled = 0
  for (const state of states) if (state === 'enabled') enabled += 1
  return {
    enabled,
    total: states.length,
    allEnabled: enabled === states.length && states.length > 0,
    someEnabled: enabled > 0 && enabled < states.length,
  }
}

/**
 * Search match: any of tool name, category **id** (`file`), or category **display name**
 * (`File operations`) hits.
 * The caller must pass the display name in the current language (`categoryLabel(t, row.category)`).
 */
export function matchesRow(row: CategorizedRow, query: string, label: string): boolean {
  const q = query.trim().toLowerCase()
  if (q === '') return true
  return row.name.toLowerCase().includes(q)
    || row.category.toLowerCase().includes(q)
    || label.toLowerCase().includes(q)
}