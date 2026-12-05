/**
 * 蒸馏队列的条目约定。
 *
 * 一行一个 JSON，只追加、不改写；行数就是游标单位。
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
  /** ISO 8601，带时区；馆长按它分日期。 */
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

/** 空字段不写、不写 null：条目要短，馆长读起来才不累。 */
export function compactEntry(entry: ImpNoteEntry): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(entry)) {
    if (value === undefined) continue
    if (typeof value === 'string' && value.trim() === '') continue
    out[key] = value
  }
  return out
}
