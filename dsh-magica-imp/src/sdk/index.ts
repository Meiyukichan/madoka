/**
 * `@meiyukichan/dsh-magica-imp/sdk`：接入插件能碰的纯类型与常量。
 *
 * 规则：运行时能力一律 `ctx.get('imp')`，这里只允许 `import type` 与纯函数。
 *
 * @module dsh-magica-imp/sdk
 */
export type { ImpConfig, ResolvedConfig } from '../host/config.ts'
export { DEFAULT_MAX_ATTACHMENTS, DEFAULT_MAX_BATCH_ENTRIES, parseDurationMs, resolveConfig } from '../host/config.ts'
export type { ImpStatus } from '../host/service.ts'
export type {
  ImpProblem,
  ImpTemplate,
  ImpTemplateDraft,
  PublishTemplateResult,
} from '../host/templates/schema.ts'
export { TEMPLATE_VERSION } from '../host/templates/schema.ts'
export type { ImpContextMessage } from '../host/context/delivery.ts'
export type {
  CreateAppInput,
  CreateAppResult,
  CreateError,
  ImpAccount,
  ImpApp,
  ImpAppView,
  InitReport,
} from '../host/apps/schema.ts'
export { APPS_VERSION } from '../host/apps/schema.ts'
export { MAX_SKILLS } from '../host/apps/registry.ts'
export type {
  ImpAppProfile,
  ImpProfileSkill,
  RemoveAppResult,
  UpdateProfilePatch,
  UpdateProfileResult,
} from '../host/apps/registry.ts'
export { TemplateRegistry } from '../host/templates/registry.ts'
export { AppRegistry } from '../host/apps/registry.ts'
export { TrackRegistry } from '../host/tracks/registry.ts'
export type {
  CreateTrackResult,
  EnsureIssueError,
  EnsureIssueOutcome,
  EnsureIssueResult,
  ImpTrack,
  IssueGateway,
  SubmitIssueInput,
} from '../host/tracks/schema.ts'
export { MAX_PREVIOUS_ISSUES, TERMINAL_STATUSES, TRACKS_VERSION, compareMsgIds, isTerminal } from '../host/tracks/schema.ts'
export type { ImpXmlNode } from '../host/context/xml.ts'
export { escapeXml, escapeXmlAttr, renderNode, truncateText } from '../host/context/xml.ts'
export type { PersonaBlockView, PersonaChannelView, PersonaContextInput, PersonaDocRef } from '../host/context/persona-context.ts'
export { buildPersonaXml } from '../host/context/persona-context.ts'
export type { ProtocolContextInput } from '../host/context/protocol-context.ts'
export { buildProtocolXml } from '../host/context/protocol-context.ts'
export type {
  ImpAttachmentDownloader,
  ImpAttachmentKind,
  ImpDeliveryResult,
  ImpInboundMessage,
  ImpLocalAttachment,
  ImpOutboundMessage,
  ImpPlatformCapabilities,
  ImpRemoteAttachment,
  MessageGateway,
  SendError,
  SendResult,
} from '../host/messages/types.ts'
export { MAX_COMMENT_CHARS, MessageRouter, composeBody, formatClock, splitBody } from '../host/messages/router.ts'
export type { ImpDeliver, ImpRoute } from '../host/messages/router.ts'
export { buildImpResponseSpec, sessionIdOf } from '../host/tools/imp-response.ts'
export type { ImpResponseSpec, ImpResponseToolDeps } from '../host/tools/imp-response.ts'
export { NOTE_BASE_DESCRIPTION, buildImpNoteSpec, noteSessionIdOf } from '../host/tools/imp-note.ts'
export type { ImpNoteRoute, ImpNoteSpec, ImpNoteToolDeps } from '../host/tools/imp-note.ts'
export type { ImpNoteEntry, ImpSkillNote } from '../host/notes/schema.ts'
export { DEFAULT_CHANNELS, NOTE_MAX_BYTES, compactEntry } from '../host/notes/schema.ts'
export { appendNote, lineCount, readSince } from '../host/notes/queue.ts'
export type { CuratorChannel, CuratorFile } from '../host/curator/schema.ts'
export { DEFAULT_MAX_ATTEMPTS, channelApplies, defaultChannels } from '../host/curator/schema.ts'
export { Curator } from '../host/curator/service.ts'
export type { CuratorRunResult, CuratorRunner, CuratorTarget, TickSummary } from '../host/curator/service.ts'
export { CuratorSessionRunner } from '../host/curator/session-runner.ts'
export type { CuratorOpen, CuratorOpenOptions, CuratorSessionRunnerOptions } from '../host/curator/session-runner.ts'
export { buildCuratorContext, curatorInstruction, templatePathsOf } from '../host/curator/context.ts'
export {
  CURATOR_CONTEXT_SECTION,
  CURATOR_IDLE_SECTION,
  CURATOR_PROTOCOL_SECTION,
  SECTION_ORDER,
  customContextSectionOf,
  personaSectionOf,
  protocolSectionOf,
} from '../host/context/sections.ts'
export { assigneeSessionOf, readLinkTable } from '../host/sessions/link.ts'
export type { LinkRecord, LinkTable } from '../host/sessions/link.ts'
export { SessionRegistry } from '../host/sessions/registry.ts'
export type { SessionRoute } from '../host/sessions/registry.ts'
export { LinkWatcher, RESOLVED_POLL_MS, UNRESOLVED_POLL_MS } from '../host/sessions/watcher.ts'
export type { LinkWatcherOptions, PollSummary } from '../host/sessions/watcher.ts'
export { assemble } from '../host/assembly.ts'
export type { AssemblyHandle, AssemblyOptions, ToolSpec } from '../host/assembly.ts'
export { PERSONA_DOCS, MEMORY_DOCS, loadPersonaContext, readDisciplineRules, readSkills } from '../host/context/persona-source.ts'
export type { PersonaSourceOptions } from '../host/context/persona-source.ts'
export { ESCALATION_REASON, InteractionBridge } from '../host/interactions/bridge.ts'
export type {
  ImpInteractionDeliver,
  ImpInteractionEvent,
  InteractionClient,
  InteractionRecord,
  InteractionPollSummary,
} from '../host/interactions/bridge.ts'
export { ChannelRegistry } from '../host/channels/registry.ts'
export { IntegrationRegistry } from '../host/integrations/registry.ts'
export { ContextRegistry } from '../host/context/registry.ts'
export type { ImpContextInput, ImpContextRegistration, RenderedContext } from '../host/context/registry.ts'
export type { ImpIntegration, ImpIntegrationAccount, LocalizedText } from '../host/integrations/registry.ts'
export type {
  ChannelRegisterResult,
  ImpChannelSummary,
  ImpDistillChannel,
  ImpPersonaBlock,
  ImpPersonaBlockContent,
  ImpPersonaBlockContext,
} from '../host/channels/registry.ts'
export { createHttpInteractionClient } from '../host/interactions/client.ts'
export type { InteractionClientOptions } from '../host/interactions/client.ts'
export { IssueProjection, MAX_CHILDREN, PROJECTION_VERSION } from '../host/issues/projection.ts'
export { createTeamworkGateway } from '../host/gateway/teamwork.ts'
export type { TeamworkGatewayOptions } from '../host/gateway/teamwork.ts'
export type { IssueProjectionOptions, ProjectionFile, ProjectionGateway, ProjectionIssue } from '../host/issues/projection.ts'
