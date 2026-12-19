/**
 * Conversation-page `conversation.composer` slot component: reads the module-level runtime and draws the card at
 * the input box's position.
 *
 * @module dsh-magica-spellbook/client/panel/Composer
 */

import { InteractionCard } from './Card.tsx'
import { interactionRuntime } from './runtime.ts'
import type { PendingInteractionRecord } from '../../shared/interaction.ts'

/**
 * Slot component.
 *
 * `key` is load-bearing: dsh's chain slot keys by registration entry; without this explicit key, switching from a
 * multi-question card on question 3 to a single-question interaction freezes the page (React reuses the instance and
 * its internal state stays on question 3).
 */
export function InteractionComposer({ matched }: { matched: unknown }): React.ReactElement | null {
  const view = matched as PendingInteractionRecord | undefined
  const runtime = interactionRuntime()
  if (view === undefined || runtime === undefined) return null
  return (
    <InteractionCard
      key={`${view.kind}:${view.id}`}
      view={view}
      t={runtime.t}
      actions={runtime.actions}
      variant="takeover"
    />
  )
}
