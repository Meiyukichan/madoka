/**
 * Periodic reminder attached to a user message's comment (as a structured annotation).
 *
 * A long assistant conversation drifts: the model starts answering complex read-only
 * questions inline, does mixed read-write work in the main session, and replies by writing
 * a comment instead of `imp_response`. Repeating the rules every few messages keeps the
 * habit from decaying.
 *
 * Both the cadence and the wording are configurable **per channel** (`ImpTrackReminder`):
 * a direct chat is quiet and a group is busy, so one cadence for both would either nag the
 * group or stay silent in the direct chat. The values come from the track record; the
 * defaults below apply when nothing was set.
 *
 * The tally is in memory and per channel: a reminder is a nudge, not a ledger, so a process
 * restart resetting it is fine. It counts **user messages only** — the router is the only
 * place platform messages arrive; execution reports and comments written by handlers never
 * pass through it.
 *
 * @module dsh-magica-castboard/host/imp/messages/reminder
 */

/**
 * Default cadence: the first user message, then every {@link REMINDER_EVERY} after it.
 *
 * That is messages 1, 11, 21, …: a new conversation is told the rules immediately, before the
 * model has a chance to settle into the wrong habits, and the restatement is spaced from there.
 */
export const REMINDER_EVERY = 10

/** The default reminder body, without the surrounding `<reminder>` tag. */
export const ASSISTANT_REMINDER_BODY = [
  'Dispatch complex read-only investigation to a subagent — searching the contents of a session log, for example.',
  'Dispatch a child issue for mixed read-write work — editing files, running shell commands, driving a browser with Playwright etc.',
  'Answer the user only with imp_response; reply to a child issue with castboard_comment (add, assigner).',
].join('\n')

/** A reminder resolved against the defaults: always concrete. */
export interface ResolvedReminder {
  /** 0 disables the reminder for this channel. */
  readonly every: number
  readonly text: string
}

/**
 * Fill in the defaults for a channel's reminder setting.
 *
 * `every: 0` is honoured as "off" — that is how a busy group turns the reminder down without
 * having to keep a custom text around.
 */
export function resolveReminder(setting?: { readonly every?: number; readonly text?: string }): ResolvedReminder {
  const every = setting?.every
  const text = setting?.text?.trim()
  return {
    every: every === undefined || !Number.isFinite(every) || every < 0 ? REMINDER_EVERY : Math.floor(every),
    text: text === undefined || text === '' ? ASSISTANT_REMINDER_BODY : text,
  }
}

/** Per-channel counter deciding when a reminder is due. */
export class ReminderTally {
  private readonly counts = new Map<string, number>()

  /**
   * Record one user message for this channel.
   *
   * @param key - Channel key (`appId/trackId`).
   * @param every - Cadence; `0` disables counting for this channel.
   * @returns True when this message should carry the reminder (1st, then every `every`th).
   */
  due(key: string, every: number): boolean {
    if (every <= 0) return false
    const count = (this.counts.get(key) ?? 0) + 1
    this.counts.set(key, count)
    // Start from message 1: tell the model the rules first so it does not form bad habits and need correcting.
    return (count - 1) % every === 0
  }

  /** How many user messages have been counted for this channel (tests and diagnostics). */
  countOf(key: string): number {
    return this.counts.get(key) ?? 0
  }
}
