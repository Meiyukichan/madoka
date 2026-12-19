/**
 * Global overlay for the interaction inbox.
 *
 * `shell.overlay` is a root-scope always-mounted slot: the sidebar entry
 * (`sidebar.panellist`) is clickable on any page, so the dialog cannot render only on the
 * board page. Otherwise clicking "Pending interactions" in the sidebar would only change
 * state with no visible response until switching back to the board.
 *
 * @module dsh-magica-castboard/client/features/interactions/overlay
 */
import { useSyncExternalStore } from 'react'

import { InteractionInbox } from './dialogs.tsx'
import type { BoardStore } from '../../data/state/index.ts'
import type { Translate } from '../../labels/index.ts'

/** Global interaction inbox: appears as soon as `interactionInboxOpen` is true, regardless of the current page. */
export function InteractionOverlay({ store, t }: { store: BoardStore; t: Translate }) {
  const state = useSyncExternalStore(listener => store.subscribe(listener), () => store.getSnapshot())
  if (!state.interactionInboxOpen) return null
  return (
    <InteractionInbox
      views={store.allInteractions()}
      taskTitleOf={sessionId => store.taskForSession(sessionId)?.title}
      store={store}
      t={t}
      onClose={() => { store.closeInteractionInbox() }}
    />
  )
}
