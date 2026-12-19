/**
 * Public entry for pending interactions (host side).
 * @module dsh-magica-agent-dsh/interactions
 */

export { collectPendingInteractions, clipArgs } from './collect.ts'
export type { CollectInteractionOptions } from './collect.ts'

export {
  isMagicaSession,
  noteMagicaSession,
  noteMagicaSessionInMemory,
  resetMagicaSessionCache,
  sessionStoreAvailable,
} from './ownership.ts'
export type { InteractionHostFace } from './ownership.ts'

export { MAX_BODY_BYTES, createInteractionHandler, interactionRoutes } from './route.ts'
export type { InteractionHandlerOptions } from './route.ts'

// Our own wire contract (paths / envelope / request bodies), not a mirror of dsh types.
export {
  INTERACTION_CHANGED_EVENT,
  INTERACTION_PATHS,
  INTERACTION_PREFIX,
  INTERACTION_TAG,
  WATERFALL_TAKEOVER,
} from '../shared/interaction.ts'

export type {
  AnswerApprovalBody,
  AnswerQuestionBody,
  CancelQuestionBody,
  InteractionAnswer,
  InteractionAnswerItem,
  InteractionAnswerValue,
  InteractionChangedEvent,
  InteractionEnvelope,
  InteractionIntent,
  InteractionListValue,
  InteractionOption,
  InteractionQuestion,
  PendingInteractionRecord,
} from '../shared/interaction.ts'
