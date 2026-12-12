/**
 * Periodic reminder appended to a user message's comment.
 *
 * A long assistant conversation drifts: the model starts answering complex read-only
 * questions inline, does mixed read-write work in the main session, and replies by writing
 * a comment instead of `imp_response`. Repeating the three rules costs a few lines every
 * fifth message and keeps the habit from decaying.
 *
 * The tally is in memory and per assistant (`appId`): a reminder is a nudge, not a ledger,
 * so it is fine for a process restart to reset it. It counts **user messages only** — the
 * router is the only place platform messages arrive; execution reports and comments written
 * by handlers never pass through it.
 *
 * @module dsh-magica-castboard/host/imp/messages/reminder
 */

/** Append the reminder on every Nth user message. */
export const REMINDER_EVERY = 5

/**
 * The reminder block, as XML so it reads like the rest of the injected context.
 *
 * Newlines are part of the shape: the block is appended to a comment body, and a one-line
 * blob would run into the user's own text.
 */
export const ASSISTANT_REMINDER = [
  '<reminder>',
  'Dispatch complex read-only investigation to a subagent — searching the contents of a session log, for example.',
  'Dispatch mixed read-write work to a child issue — editing files, running shell commands, driving a browser with Playwright such as.',
  'Answer the user only with imp_response; reply to a child issue with castboard_comment (add, assigner).',
  '</reminder>',
].join('\n')

/** Append the reminder to the end of a comment body, separated by a blank line. */
export function withReminder(body: string, reminder: string = ASSISTANT_REMINDER): string {
  return `${body}\n\n${reminder}`
}

/** Per-assistant counter deciding when a reminder is due. */
export class ReminderTally {
  private readonly counts = new Map<string, number>()

  /**
   * Record one user message for this assistant.
   *
   * @returns The reminder to append when this message is a multiple of {@link REMINDER_EVERY},
   *          otherwise undefined.
   */
  next(appId: string): string | undefined {
    const count = (this.counts.get(appId) ?? 0) + 1
    this.counts.set(appId, count)
    return count % REMINDER_EVERY === 0 ? ASSISTANT_REMINDER : undefined
  }

  /** How many user messages have been counted for this assistant (tests and diagnostics). */
  countOf(appId: string): number {
    return this.counts.get(appId) ?? 0
  }
}
