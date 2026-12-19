/**
 * Browser-side entry point (`dsh-magica-spellbook/client`).
 *
 * Note: spellbook is a **library**, not a plugin, so it exports no `apply` / `inject`;
 * the client half of a consuming plugin writes its own `apply(ctx)`, calls `createInteractionSurface` inside it,
 * and renders `DirectoryBrowser` in its own settings panel.
 *
 * @module dsh-magica-spellbook/client
 */

export * from './panel/index.ts'
export {
  INTERACTION_PATHS,
  INTERACTION_PREFIX,
  INTERACTION_TAG,
} from '../shared/interaction.ts'
export type {
  AnswerApprovalBody,
  AnswerQuestionBody,
  CancelQuestionBody,
  InteractionAnswer,
  InteractionAnswerItem,
  InteractionAnswerValue,
  InteractionEnvelope,
  InteractionIntent,
  InteractionListValue,
  InteractionOption,
  InteractionQuestion,
  PendingInteractionRecord,
} from '../shared/interaction.ts'
