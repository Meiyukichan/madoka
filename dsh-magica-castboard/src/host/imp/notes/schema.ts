/**
 * Conventions for distillation queue entries.
 *
 * One JSON per line, append-only, never rewritten; line count is the cursor unit.
 *
 * @module dsh-magica-castboard/host/imp/notes/schema
 */
export const DEFAULT_CHANNELS = ['persona', 'skill', 'memory'] as const
export type DefaultChannel = (typeof DEFAULT_CHANNELS)[number]

export const NOTE_MAX_BYTES = 8 * 1024

export interface ImpSkillNote {
  readonly action: 'add' | 'update' | 'remove'
  readonly id?: string
  readonly label?: string
  readonly path?: string
  readonly summary?: string
}

export interface ImpNoteEntry {
  /** ISO 8601 with timezone; the curator groups by it for dates. */
  readonly at: string
  readonly channel: string
  readonly kind: 'task' | 'reflection' | 'person' | 'trait' | 'skill'
  readonly outcome?: 'done' | 'partial' | 'failed'
  readonly appId: string
  readonly trackId?: string
  readonly issueId?: string
  readonly who?: string
  readonly what_done?: string
  readonly errors?: string
  readonly reflection?: string
  readonly self_note?: string
  readonly people?: string
  readonly goal?: string
  readonly skill?: ImpSkillNote
}

/** Do not write empty fields or null: entries should stay short so the curator has less to read. */
export function compactEntry(entry: ImpNoteEntry): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(entry)) {
    if (value === undefined) continue
    if (typeof value === 'string' && value.trim() === '') continue
    out[key] = value
  }
  return out
}
