/**
 * `@meiyukichan/dsh-magica-imp`: the **contract** between IM access plugins and the assistant host.
 *
 * It is almost entirely types and a few constants — the implementation (services, interaction bridge, context
 * registration) lives in `@meiyukichan/dsh-magica-castboard`. Access plugins use it like this:
 *
 * ```ts
 * import type { ImpService } from '@meiyukichan/dsh-magica-imp'
 * const imp = ctx.get('imp') as ImpService | undefined
 * ```
 *
 * Why a separate package: the contract used to be copied by hand into each access plugin, so changing the host's
 * signature caused no compile error and only surfaced as silent runtime degradation. With the types centralized here,
 * a signature change breaks every consumer at compile time.
 *
 * Why almost pure types: cross-plugin imports are limited to `import type` (the 0.2 purity rule); without runtime
 * code, Node cannot resolve a second module instance, so there is no "two copies of state" problem. The only runtime
 * export is `IMP_SDK_VERSION`, used for the handshake.
 *
 * @module dsh-magica-castboard/host/imp contract package (implementation in castboard)
 */

/** Handshake version between SDK and implementation: +1 on breaking interface changes, so access plugins can judge compatibility. */
export const IMP_SDK_VERSION = 2

/**
 * Reminder cadence for one channel (direct message / group).
 *
 * In long conversations the assistant drifts: it answers complex read-only queries directly as ordinary questions,
 * keeps mixed read/write work in the main session, and replies to users with comments instead of `imp_response`.
 * Every few user messages the host attaches a `<reminder>` note to the comment restating the rules.
 *
 * Why configure per channel rather than globally: direct messages are sparse and refresh slowly, while group chats
 * are dense and refresh fast — the same interval would spam groups. Each channel has its own setting, independent of others.
 */
export interface ImpTrackReminder {
  /**
   * Remind every N user messages; `1` = every message, `0` = this channel never reminds.
   *
   * Defaults to the host's value (the 1st message + every 10 after that).
   */
  readonly every?: number
  /**
   * Reminder body (**without** the `<reminder>` tags; the host wraps it). Defaults to the host's built-in text.
   */
  readonly text?: string
}

/** Assistant skill: name + one-sentence description. */
export interface ImpSkill {
  readonly name: string
  readonly description: string
}

/** Assistant profile (settings-panel backfill and initial values at creation). */
export interface ImpAppProfile {
  readonly name: string
  readonly persona: string
  readonly skills: readonly ImpSkill[]
}

/** Input for creating an assistant. */
export interface ImpCreateAppInput {
  readonly name: string
  readonly templateId: string
  readonly persona?: string
  /** Platform identity used by `<assistant bot="…">`: access plugins pass platform-side ids. */
  readonly account: { readonly bot: string; readonly owner: string }
}

/** Result of creating an assistant. */
export type ImpCreateAppResult =
  | { readonly ok: true; readonly app: { readonly appId: string } }
  | { readonly ok: false; readonly error: string }

/** Profile update patch: pass only the fields to change. */
export interface ImpUpdateProfilePatch {
  readonly name?: string
  readonly persona?: string
  readonly skills?: readonly ImpSkill[]
}

/** A data node in the context; imp escapes and truncates it uniformly before writing XML. */
export interface ImpXmlNode {
  readonly tag: string
  readonly attrs?: Readonly<Record<string, string>>
  /** Single-line body; choose one of `text` / `lines` / `children`. */
  readonly text?: string
  /** Multi-line body (each entry renders as one line); choose one of `text` / `lines` / `children`. */
  readonly lines?: readonly string[]
  readonly children?: readonly ImpXmlNode[]
}

/** Entry of the persona summary block: one line of `name: description`. */
export interface ImpChannelSummary {
  /** One sentence: when to look at this library. */
  readonly hint: string
  /** What the library contains; ≤8 entries per channel, ≤200 characters combined with other channels. */
  readonly entries: readonly { readonly name: string; readonly description: string }[]
}

/** Input for a channel extension node: the assistant that owns the channel at render time. The channel id is known to the registrant via closure and is not repeated here. */
export interface ImpChannelContext {
  readonly app: {
    readonly appId: string
    readonly name: string
    /** Assistant library directory (root for persona / skill files). */
    readonly libraryDir: string
  }
}

/**
 * A custom distillation channel: access plugins use it to declare "their own library" in an assistant.
 *
 * Four concerns, each with one job — `targets` decides where to write, `summary` tells the model what the library
 * contains, `templates` provide the initial skeleton of library files, and `renderContext` / `renderProtocol` append nodes.
 */
export interface ImpDistillChannel {
  /** Lowercase alphanumerics and hyphens; globally unique (must not collide with built-in persona / skill / memory either). */
  readonly id: string
  /** Display name; `zh` is used for the channel line in `imp_note`. */
  readonly label: { readonly zh: string; readonly en: string }
  /** Applies only to these template labels; at least one. */
  readonly labels: readonly string[]
  /** Write targets (relative to the assistant library); at least one, used after distillation to decide whether anything was written. */
  readonly targets: readonly string[]
  /** Distillation guidance: write only what the templates cannot express. */
  readonly guidance: string
  /** Persona summary block: tells the model what this library contains. */
  readonly summary?: ImpChannelSummary
  /** Library file templates (relative path → content, ≤16 files, ≤32KB each); after loading they land in `<storages>/imp/scaffold/<id>/`. */
  readonly templates?: Readonly<Record<string, string>>
  /** Extension nodes for each distillation round's context, inserted after `</templates>`. */
  readonly renderContext?: (input: ImpChannelContext) => readonly ImpXmlNode[] | undefined
  /** Extension nodes for the assistant protocol, inserted after `</relay>`. */
  readonly renderProtocol?: (input: ImpChannelContext) => readonly ImpXmlNode[] | undefined
  /** One extra line appended to the `imp_note` description. */
  readonly toolHint?: string
}

/**
 * Capability surface the assistant host exposes (`ctx.get('imp')` shape).
 *
 * Lists only what access plugins actually use; internals (curator, registry, projections, etc.) are not part of the contract.
 */
export interface ImpService {
  readonly apps: {
    /** Create an assistant (lands a persona/skills + imp-tracks root in the library). */
    create(input: ImpCreateAppInput): Promise<ImpCreateAppResult>
    /** All assistants. */
    list(): readonly ImpAppSummary[]
    /** Get one by appId. */
    get(appId: string): ImpAppSummary | undefined
    /** Get one by name (first match on duplicates). */
    byName(name: string): ImpAppSummary | undefined
    /** Callback when the assistant table changes (add/remove/profile update). */
    onChange(listener: () => void): () => void
    /** Fill in `<assistant bot>`: earlier assistants lack this field; add it when binding. */
    setBot?(appId: string, bot: string): Promise<void>
    /** Bind the owner: `overwrite` corrects an old shared-library account name. */
    setOwner?(appId: string, owner: string, options?: { readonly overwrite?: boolean }): Promise<void>
    /** Read the assistant profile (name / persona / skills), for settings-panel backfill. */
    readProfile?(appId: string): ImpAppProfile | undefined
    /** Update the assistant profile. */
    updateProfile?(appId: string, patch: ImpUpdateProfilePatch): Promise<{ readonly ok: boolean; readonly error?: string }>
    /** Re-persist from the current profile files (call after editing persona/skills on disk). */
    reinitialize?(appId: string): readonly string[]
  }

  readonly tracks: {
    /** Create a track for one IM channel (direct message / group), bound to an issue. */
    createTrack(appId: string, input: { readonly label?: string }): { readonly trackId: string }
    /** Read the channel cursor (`lastMsgAt`), used as the starting point when backfilling history. */
    getTrack(appId: string, trackId: string): ImpTrackView | undefined
    /** All channels of one assistant. */
    tracksOf(appId: string): readonly ImpTrackView[]
    /** Look up a channel (including its assistant) from an issue. */
    trackOfIssue(issueId: string): { readonly appId: string; readonly track: ImpTrackView } | undefined
    /** All current assistant issues (including history). */
    allIssueIds(): readonly string[]
    /** Whether this message was already processed (dedupe cursor). */
    hasSeen(appId: string, trackId: string, msgId: string, at?: number): boolean
    /** Record one processed message. */
    markSeen(appId: string, trackId: string, msgId: string, at?: number): boolean
    /** End of a turn: update the channel's activity time. */
    touchTurn(appId: string, trackId: string): void
    /** Change only the channel label (leave the issue alone). */
    relabel(appId: string, trackId: string, label: string): void
    /** Rewrite the issue title as `assistant name - channel label`. */
    retitle(appId: string, trackId: string): Promise<{ readonly ok: boolean; readonly error?: string }>
    /**
     * Set a channel's reminder cadence and text; pass `undefined` to restore host defaults.
     *
     * Optional method: earlier hosts lack it, so callers can check with `?.` (per-channel reminder configuration is new in 0.2).
     */
    setReminder?(appId: string, trackId: string, reminder: ImpTrackReminder | undefined): void
    /** Read a channel's reminder setting; returns `undefined` if never set (meaning defaults). */
    reminderOf?(appId: string, trackId: string): ImpTrackReminder | undefined
    /** Remove all channels of an assistant (used when deleting the assistant). */
    removeApp(appId: string): void
  }

  readonly messages: {
    /** Inbound message: dedupe, post a comment, wake the session. */
    send(input: ImpSendInput): Promise<ImpSendResult>
    /** Subscribe to outbound: content sent with `imp_response` in a session is delivered back here. */
    onResponse(label: string, deliver: ImpResponseDeliver): () => void
    /** Register an attachment downloader: it saves inbound attachments that only provide `url`. */
    onDownload?(label: string, download: (input: ImpDownloadInput) => Promise<{ readonly path: string }>): () => void
    /** Declare this platform's attachment capabilities (image/file/link). */
    setCapabilities?(label: string, capabilities: ImpPlatformCapabilities): () => void
    /** Read this platform's attachment capabilities. */
    capabilitiesOf?(label: string): ImpPlatformCapabilities
  }

  /** Pending interactions (questions / approvals); absent when the host has no interaction surface. */
  readonly interactions?: ImpInteractionFace

  /** Assistant templates: access plugins register their own at startup (one label per platform). */
  readonly templates?: {
    publish(draft: ImpTemplateDraft): Promise<ImpPublishTemplateResult>
    list(): readonly ImpTemplate[]
    get(templateId: string): ImpTemplate | undefined
    /** Validate a draft and return the list of problems (empty array = publishable). */
    validate(draft: ImpTemplateDraft): readonly { readonly field: string; readonly code: string }[]
  }

  /**
   * Custom distillation channels: access plugins declare "their own library".
   *
   * Registration throws on failure (duplicate id, empty `targets`, over-limit `summary` / `templates`, unsafe paths),
   * so plugins discover the problem at startup rather than on the first distillation.
   */
  readonly distillChannels?: {
    /** Register a channel; returns an unregister function (put it in `ctx.effect`). */
    register(channel: ImpDistillChannel): () => void
    /** Registered custom channels (excluding built-in persona / skill / memory). */
    list(): readonly ImpDistillChannel[]
  }
}

/** Assistant summary (for lists and lookups). */
export interface ImpAppSummary {
  readonly appId: string
  readonly name: string
  readonly templateId: string
  /** Assistant library directory (root for persona / skill files). */
  readonly libraryDir: string
}

/** Channel summary. */
export interface ImpTrackView {
  readonly trackId: string
  readonly label: string
  readonly issueId?: string
  readonly lastMsgAt?: number
}

/** Attachment download input (used when an inbound attachment only carries `url`). */
export interface ImpDownloadInput {
  readonly kind: ImpAttachmentKind
  readonly url?: string
  readonly name?: string
}

/** Platform attachment capabilities. */
export interface ImpPlatformCapabilities {
  readonly group?: boolean
  readonly image?: boolean
  readonly file?: boolean
  readonly link?: boolean
}

/**
 * Template draft: excludes the version / rev / timestamps maintained by imp.
 *
 * Access plugins publish their own templates; `label` decides which channel outbound messages are delivered through.
 */
export interface ImpTemplateDraft {
  readonly templateId: string
  readonly label: string
  readonly name: { readonly zh: string; readonly en?: string }
  readonly description: string
  readonly plugin: string
  readonly persona?: string
  readonly channels?: Readonly<Record<string, { readonly templates: Readonly<Record<string, string>> }>>
}

/** On-disk template shape: draft + format version + revision number + timestamps. */
export interface ImpTemplate extends ImpTemplateDraft {
  readonly version: number
  readonly rev: number
  readonly createdAt: number
  readonly updatedAt: number
}

export type ImpPublishTemplateResult =
  | { readonly ok: true; readonly template: ImpTemplate; readonly created: boolean; readonly unchanged: boolean }
  | { readonly ok: false; readonly error: 'template-id-taken'; readonly owner: string }
  | { readonly ok: false; readonly error: 'label-taken'; readonly owner: string }
  | { readonly ok: false; readonly error: 'invalid'; readonly problems: readonly { readonly field: string; readonly code: string }[] }

/** Attachment kind. */
export type ImpAttachmentKind = 'image' | 'file' | 'link'

/**
 * Inbound attachment: handed to imp as-is by the platform.
 *
 * `path` is the fast path when "the channel already downloaded it"; given only `url`/`kind`, the access plugin handles downloading.
 */
export interface ImpRemoteAttachment {
  readonly kind: ImpAttachmentKind
  readonly name?: string
  readonly url?: string
  /** Give an absolute path directly when the channel has already downloaded it. */
  readonly path?: string
  readonly size?: number
  readonly mime?: string
}

/** Structured context annotation owned by the integration plugin; rendered next to the comment. */
export interface ImpInboundAnnotation {
  readonly tag: string
  readonly text: string
}

/** One inbound message. */
export interface ImpSendInput {
  readonly appId: string
  readonly trackId: string
  readonly author: { readonly account: string; readonly displayName?: string }
  readonly text?: string
  readonly attachments?: readonly ImpRemoteAttachment[]
  readonly msgId?: string
  /** Platform timestamp (milliseconds): used by both the dedupe cursor and history backfill. */
  readonly at?: number
  /**
   * Optional annotations to attach to the comment written for this message, e.g. a platform adapter's
   * one-off chat-history context. The host renders them as XML siblings of the comment.
   */
  readonly annotations?: readonly ImpInboundAnnotation[]
}

export interface ImpSendResult {
  readonly ok: boolean
  readonly duplicate?: boolean
  readonly warnings?: readonly string[]
  readonly error?: string
}

/** Outbound delivery: send a session reply to the platform. */
export type ImpResponseDeliver = (
  message: {
    readonly text: string
    readonly attachments?: readonly string[]
    /** Mention target in a group chat (open_id or `all`); the platform adapter turns it into a mention with its own protocol. */
    readonly at?: string
  },
  route?: { readonly label: string; readonly appId: string; readonly trackId: string },
) => Promise<{ readonly ok: boolean; readonly deliveredTo?: string; readonly error?: string }>
  | { readonly ok: boolean; readonly deliveredTo?: string; readonly error?: string }

/** Interaction answer surface: access plugins send the user's choice on the platform back. */
export interface ImpInteractionFace {
  answer(input: {
    readonly interactionId: string
    readonly approved?: boolean
    readonly answer?: string
    readonly selected?: readonly string[]
  }): Promise<'answered' | 'not-found' | 'invalid'>
  cancel(interactionId: string): Promise<'cancelled' | 'not-found'>
}

/** Interaction event: access plugins push cards based on it. */
export interface ImpInteractionEvent {
  readonly event: 'requested' | 'closed'
  readonly sessionId?: string
  readonly appId?: string
  readonly trackId?: string
  readonly label?: string
  readonly interaction: {
    readonly id: string
    readonly kind: 'approval' | 'question'
    readonly title: string
    readonly body: string
    readonly options?: readonly { readonly label: string; readonly description?: string }[]
    readonly multiSelect?: boolean
    readonly createdAt: number
  }
  readonly outcome?: 'answered' | 'rejected' | 'cancelled' | 'expired'
}

/** Subscribe to interaction events. */
export type ImpInteractionDeliver = (event: ImpInteractionEvent) => Promise<void> | void
