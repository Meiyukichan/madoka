/**
 * Curator ledger `curator.json`: one persistent ephemeral session plus a cursor per queue.
 *
 * @module dsh-magica-castboard/host/imp/curator/schema
 */
import type { ImpXmlNode } from '../context/xml.ts'

export const CURATOR_VERSION = 1 as const

export interface QueueCursor {
  /** Lines consumed; advances only after successful processing. */
  readonly consumed: number
  /**
   * Consecutive failures for the current batch. Stored in the ledger rather than memory because
   * the count must survive restarts; otherwise every restart would reset the "park after 3
   * consecutive failures" counter (same meaning as castboard portrait sessions' `attempts`).
   */
  readonly attempts?: number
}

export interface CuratorFile {
  readonly version: number
  /**
   * Current session. Empty string = create one on the next tick.
   *
   * It is written the moment the session opens successfully, not after the turn succeeds;
   * otherwise a failed turn would not record an id and the next tick would create another one
   * for lack of a resumable session, piling up curator sessions with every failure.
   */
  readonly sessionId: string
  readonly queues: Readonly<Record<string, Readonly<Record<string, QueueCursor>>>>
  readonly lastDrainAt?: number
  readonly lastDrainOk?: boolean
  readonly failureCount: number
  readonly lastError?: string
  /** Backoff deadline after the last failure (ms timestamp); no session is opened before it. */
  readonly retryNotBefore?: number
}

/** Assistant info passed to channel extension nodes (shared by distillation context and protocol rendering). */
export interface CuratorChannelInput {
  readonly appId: string
  readonly appName: string
  /** Assistant library directory. */
  readonly cwd: string
}

export interface CuratorChannel {
  readonly id: string
  /** Paths it may write (relative to the assistant root); used for success detection and boundary checks. */
  readonly writes: readonly string[]
  /** Channel guidance injected each turn. */
  readonly guidance: string
  /** Applies only to these template labels; all templates by default. */
  readonly labels?: readonly string[]
  /** Maximum retries for a failed batch before parking (default 3). */
  readonly maxAttempts?: number
  /**
   * Extension nodes for the per-turn distillation context, inserted after `</templates>`.
   *
   * Only custom channels provide these; the three built-in channels do not, so that XML is
   * byte-for-byte unchanged for them.
   */
  readonly renderContext?: (input: CuratorChannelInput) => readonly ImpXmlNode[] | undefined
}

export const DEFAULT_MAX_ATTEMPTS = 3
export const QUEUE_COMPACT_BYTES = 512 * 1024
export const QUEUE_COMPACT_QUIET_MS = 5 * 60_000
/** How long to wait after a failed turn before opening a session; same value as the router's `OPEN_RETRY_MS`. */
export const FAILED_OPEN_BACKOFF_MS = 30_000

/** Write scopes and guidance for the three default channels. */
export function defaultChannels(): readonly CuratorChannel[] {
  return [
    {
      id: 'persona',
      // `person.md` is **not writable**: it is "never touched by distillation", comes only from
      // creation parameters, and belongs to the human afterwards. Excluding it via `writes` is
      // stronger than saying "never touch" in the guidance — it does not take part in the
      // written-or-not check, and is not among the paths `<writes>` shows the model either.
      writes: [
        'persona/character.md',
        'persona/discipline.md',
        'persona/goals.md',
        'persona/places.md',
        'persona/relationships',
      ],
      labels: undefined,
      guidance: 'Update persona/ in place. Only durable self-facts: character, discipline (only explicit must/never, tagged [observed YYYY-MM-DD]), goals, places, relationships. Never touch person.md.\n'
        // The character.md template is an empty file (the base setting carries no comments), so the
        // format lives here: one durable trait per line, the 350-character budget, and what
        // counts as durable.
        + 'character.md: one durable trait per line, tagged [observed YYYY-MM-DD] or [inferred]; a trait is durable when it would still be true next month, so moods and task facts do not belong; keep the whole file under 350 characters and merge near-duplicates instead of appending.',
    },
    {
      id: 'skill',
      writes: ['skills.json'],
      guidance: 'Append to skills.json as { name, description }. Only skills, MCP servers and workflows the user actually prefers; update an existing entry instead of adding a duplicate; skip anything you cannot describe how to invoke.',
    },
    {
      id: 'memory',
      writes: ['memory', 'index.md'],
      guidance: 'Write memory/events/<YYYY-MM>/<DD>.md, topics/<slug>.md, projects/<slug>.md, lessons.md, errors.md, then rebuild index.md last. If nothing in this batch is worth keeping, append a single <!-- noop --> line to today\'s event file.',
    },
  ]
}

/** Whether the channel applies to this template label. */
export function channelApplies(channel: CuratorChannel, label: string): boolean {
  return channel.labels === undefined || channel.labels.includes(label)
}
