/**
 * Lark service: connects Feishu events to the imp abstraction.
 *
 * One Feishu bot = one imp app; one chat_id = one imp track.
 * Issues / comments / attachments / interactions all live in imp; lark only does "platform I/O + identity mapping".
 *
 * @module dsh-magica-imp-lark/service
 */
import type { ImpInteractionFace, ImpService } from '@meiyukichan/dsh-magica-imp'

import type { LarkInboundMessage } from './lark/normalize.ts'
import type { LarkOutbound } from './lark/outbound.ts'
import { answeredCard, type QuestionCardInput } from './lark/cards.ts'
import { parseCardAction } from './imp/interactions.ts'
import { SessionStore, type LarkChatType, type LarkSession } from './store/sessions.ts'

function historyClock(at: number | undefined): string {
  if (at === undefined) return '--:--:--'
  const date = new Date(at)
  if (Number.isNaN(date.getTime())) return '--:--:--'
  const pad = (value: number): string => String(value).padStart(2, '0')
  return `${String(date.getFullYear())}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} `
    + `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`
}

/**
 * The imp capability surface: **taken only from the SDK**, never hand-copied in this package.
 *
 * A hand-copied signature drifting causes no compile error and only surfaces as silent runtime degradation; with `import type`
 * any imp signature change fails compilation here.
 */
export type { ImpInteractionFace } from '@meiyukichan/dsh-magica-imp'
export type ImpFace = ImpService

export interface LarkServiceOptions {
  readonly appId: string
  readonly botName: string
  readonly templateId: string
  /** imp template label (outbound delivery uses it); defaults to lark. */
  readonly label: string
  readonly imp: ImpFace
  readonly sessions: SessionStore
  readonly outbound: LarkOutbound
  readonly attachments: (input: {
    chatId: string
    messageId: string
    key: string
    kind: 'image' | 'file'
    name?: string
  }) => Promise<{ path: string }>
  readonly log?: (level: 'info' | 'warn', event: string, detail: string) => void
  /** Allowlist of identity keys (`union_id`); empty means no restriction. */
  readonly allowlist?: () => readonly string[]
  /**
   * Whether the user acknowledged that "an empty allowlist = any Feishu user can drive the local Agent".
   *
   * With an empty list and no acknowledgment, inbound messages are all rejected (`allowlist-unconfirmed`), so a freshly installed assistant does not open to all of Feishu
   * without the user knowing; after acknowledgment it returns to "unrestricted", and everyone in the group speaks as usual.
   */
  readonly allowlistAcknowledged?: () => boolean
  /** Group name (issue title only; best effort). */
  readonly chatName?: (chatId: string) => Promise<string | undefined>
  /** Bot identity (/bot/v3/info). */
  readonly botInfo?: () => Promise<{ openId?: string; name?: string }>
  /**
   * Directory name by per-app `open_id`. Only used as the first choice for display
   * names; identity is never keyed on it. May fail without contact permission.
   */
  readonly userName?: (openId: string) => Promise<string | undefined>
  /** Chat member names keyed by `union_id` (needs only `im:chat.members:read`). */
  readonly chatMembers?: (chatId: string) => Promise<Map<string, string>>
  /**
   * Reminder settings for this channel (period / text), written when the track is created and applied per channel afterwards.
   *
   * Direct and group message density differs by an order of magnitude, so the caller supplies a different period per `chatType`.
   */
  readonly reminder?: (chatType: LarkChatType) => { readonly every?: number; readonly text?: string } | undefined
  /** Name used when first creating the imp assistant for this chat (the Feishu app name). */
  readonly nameOf?: (appId: string) => string | undefined
  /** The imp app id corresponding to this Feishu assistant (when already created). */
  readonly impAppIdOf?: (appId: string) => string | undefined
  /** Persist the mapping after first creating the imp app. */
  readonly saveImpAppId?: (appId: string, impAppId: string) => void
}

export interface IngestResult {
  readonly ok: boolean
  readonly appId?: string
  readonly trackId?: string
  readonly duplicate?: boolean
  readonly error?: string
}

export class LarkService {
  private readonly options: LarkServiceOptions
  private readonly sessions: SessionStore
  /** Our own bot open_id (resolved lazily once); undefined = not yet obtained or unavailable. */
  private ownBotId: string | undefined
  private ownBotIdResolved = false
  /** Initial history fetched on bot-added; attached once to the first new group message. */
  private readonly pendingHistory = new Map<string, { readonly text: string; readonly messageIds: ReadonlySet<string> }>()

  constructor(options: LarkServiceOptions) {
    this.options = options
    this.sessions = options.sessions
  }

  /**
   * Remember messages that existed in a group before this bot joined. They are not sent as
   * separate prompts: the first new message carries them as one `<lark_history>` annotation.
   */
  async rememberGroupHistory(chatId: string, messages: readonly LarkInboundMessage[]): Promise<void> {
    if (messages.length === 0) {
      this.pendingHistory.delete(chatId)
      return
    }
    let names = new Map<string, string>()
    try {
      names = await this.options.chatMembers?.(chatId) ?? new Map()
    } catch {
      names = new Map()
    }
    const lines = messages.map(item => {
      const name = item.senderName?.trim() || names.get(item.senderId) || item.senderId
      const body = item.text.trim() === '' ? '(no text)' : item.text.trim()
      return `[${historyClock(item.at)}] ${name}: ${body}`
    })
    this.pendingHistory.set(chatId, {
      text: [`Recent group messages before the bot joined (oldest first, ${String(messages.length)} total):`, ...lines].join('\n'),
      messageIds: new Set(messages.map(item => item.messageId)),
    })
  }

  /**
   * The bot was removed from a group: drop its pending one-off history and per-chat caches,
   * and retire the binding (shared-library history stays; a later re-add starts a new binding).
   * The app-level WebSocket is intentionally left running for the bot's other chats.
   */
  async handleBotRemoved(chatId: string): Promise<void> {
    this.pendingHistory.delete(chatId)
    this.memberCache.delete(chatId)
    this.labelledChats.delete(chatId)
    this.nameCache.clear()
    await this.sessions.ready()
    this.sessions.retire({ appId: this.options.appId, chatId })
  }

  async ingest(message: LarkInboundMessage): Promise<IngestResult> {
    try {
      await this.sessions.ready()
      // Never feed our own messages back: Feishu `group_msg.include_bot:read` does not push our own messages anyway,
      // but history backfill and edge cases may still surface them, so this is a second guard. Other bots' messages are processed as usual —
      // two assistants in one group rely on this to see what the other said.
      if (await this.isOwnMessage(message)) {
        this.log('info', 'message-self-skipped', `${message.chatId} ${message.messageId}`)
        return { ok: true }
      }
      const allowlist = this.options.allowlist?.() ?? []
      // An empty list is not safe: it means "any Feishu user can drive the local Agent". Until the user explicitly acknowledges it,
      // nothing is allowed instead of silently opening up; after acknowledgment it returns to "unrestricted", and everyone in the group speaks as usual.
      if (allowlist.length === 0 && !(this.options.allowlistAcknowledged?.() ?? false)) {
        this.log('warn', 'allowlist-unconfirmed', `${message.chatId} sender=${message.senderId}: open mode not acknowledged`)
        return { ok: false, error: 'not-acknowledged' }
      }
      if (allowlist.length > 0 && !allowlist.includes(message.senderId)) {
        this.log('info', 'message-blocked', `${message.chatId} sender=${message.senderId}`)
        return { ok: false, error: 'not-allowed' }
      }
      // The group name may have changed while the plugin was stopped: recheck on this group's first message after this load
      // (the API may not have returned the new name at load time). Only for **existing** sessions — new ones already fetch the latest name.
      if (message.chatType === 'group' && !this.labelledChats.has(message.chatId)) {
        this.labelledChats.add(message.chatId)
        const known = this.sessions.get({ appId: this.options.appId, chatId: message.chatId })
        if (known !== undefined) {
          await this.syncChatLabel(known).catch(error => {
            this.log('warn', 'channel-relabel-failed', `${message.chatId}: ${error instanceof Error ? error.message : String(error)}`)
          })
        }
      }
      const binding = await this.ensureBinding(message)

      // The comment body carries "id name": the id is the identity key, the name is for humans.
      const senderName = message.senderName?.trim() ?? await this.userNameOf(message)
      // Identity fill-in must run on **every message**: an already-bound session does not take ensureBinding's create branch again,
      // so filling it only at creation would leave the shared-library account name written earlier (`shared-account`) uncorrectable forever.
      await this.bindIdentity(binding.appId, { ...message, senderName: senderName ?? message.senderName })
      // imp distinguishes images and files by `kind`, which must be passed here; the old hand-written interface allowed omitting it, losing the kind.
      const attachments: { kind: 'image' | 'file'; path: string; name?: string }[] = []
      if (message.attachments.length > 0) {
        this.log('info', 'attachments-received', `${message.chatId}: ${String(message.attachments.length)}`)
      }
      for (const attachment of message.attachments) {
        try {
          // Dev-injected attachments supply a local path directly (the `key` is the path); only real messages go through Feishu download.
          const localPath = (attachment as { path?: string }).path
          if (localPath !== undefined) {
            attachments.push({ kind: attachment.kind, path: localPath, ...(attachment.name === undefined ? {} : { name: attachment.name }) })
            continue
          }
          const saved = await this.options.attachments({
            chatId: message.chatId,
            messageId: message.messageId,
            key: attachment.key,
            kind: attachment.kind,
            ...(attachment.name === undefined ? {} : { name: attachment.name }),
          })
          attachments.push({ kind: attachment.kind, path: saved.path, ...(attachment.name === undefined ? {} : { name: attachment.name }) })
        } catch (error) {
          this.log('warn', 'attachment-failed', error instanceof Error ? error.message : String(error))
        }
      }

      const pendingHistory = message.chatType === 'group' ? this.pendingHistory.get(message.chatId) : undefined
      const historyAnnotation = pendingHistory !== undefined && !pendingHistory.messageIds.has(message.messageId)
        ? { tag: 'lark_history', text: pendingHistory.text }
        : undefined
      const send = async (trackId: string): Promise<{ ok: boolean; duplicate?: boolean; error?: string }> =>
        await this.options.imp.messages.send({
          appId: binding.appId,
          trackId,
          author: {
            account: message.senderId,
            ...(senderName === undefined ? {} : { displayName: senderName }),
          },
          ...(message.text === '' ? {} : { text: message.text }),
          ...(attachments.length === 0 ? {} : { attachments }),
          ...(historyAnnotation === undefined ? {} : { annotations: [historyAnnotation] }),
          msgId: message.messageId,
        ...(message.at === undefined ? {} : { at: message.at }),
        })

      let result = await send(binding.trackId)
      // imp's registry does not have this channel (cleaned up / different host process): recreate the channel and send again.
      // This makes "delete the old issue and create a new one" transparent to the IM side.
      if (!result.ok && result.error === 'track-not-found') {
        this.log('warn', 'track-missing-recreate', `${message.chatId} track=${binding.trackId}`)
        const recreated = await this.ensureBinding(message, { recreate: true })
        result = await send(recreated.trackId)
        if (result.ok && result.duplicate !== true && historyAnnotation !== undefined) {
          this.pendingHistory.delete(message.chatId)
          this.log('info', 'group-history-attached', message.chatId)
        }
        return {
          ok: result.ok,
          appId: recreated.appId,
          trackId: recreated.trackId,
          ...(result.duplicate === true ? { duplicate: true } : {}),
          ...(result.error === undefined ? {} : { error: result.error }),
        }
      }
      if (result.ok && result.duplicate !== true && historyAnnotation !== undefined) {
        this.pendingHistory.delete(message.chatId)
        this.log('info', 'group-history-attached', message.chatId)
      }
      return {
        ok: result.ok,
        appId: binding.appId,
        trackId: binding.trackId,
        ...(result.duplicate === true ? { duplicate: true } : {}),
        ...(result.error === undefined ? {} : { error: result.error }),
      }
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) }
    }
  }

  /** Find or create the chat binding: one Feishu assistant = one imp app, one chat = one track. */
  async ensureBinding(
    message: LarkInboundMessage,
    options: { readonly recreate?: boolean } = {},
  ): Promise<{ appId: string; trackId: string }> {
    const existing = this.sessions.get({ appId: this.options.appId, chatId: message.chatId })
    if (existing !== undefined && !existing.retired && options.recreate !== true) {
      return { appId: existing.impAppId, trackId: existing.impTrackId }
    }

    let impAppId = this.options.impAppIdOf?.(this.options.appId) ?? existing?.impAppId
    if (impAppId === undefined) {
      // Settings (persona / skills) live in imp; only the name is given here, defaulting to the template persona.
      const created = await this.options.imp.apps.create({
        name: this.options.nameOf?.(this.options.appId) ?? this.options.botName,
        templateId: this.options.templateId,
        // `<assistant bot="…">` must identify which bot it is: bind the Feishu appId.
        account: { bot: this.options.appId, owner: '' },
      })
      if (!created.ok) throw new Error(`imp app create failed: ${created.error}`)
      impAppId = created.app.appId
      this.options.saveImpAppId?.(this.options.appId, impAppId)
    }

    // The channel label goes into the issue title (`assistant name - channel label`): real group name for groups, peer name for direct chats.
    const label = await this.channelLabel(message)
    const track = this.options.imp.tracks.createTrack(impAppId, { label })
    // Reminder periods are set per channel: sparse direct chats and dense groups each get their own tier. The method itself is optional (older hosts lack it),
    // so calling it with `?.` falls back to the host default without affecting messaging.
    const reminder = this.options.reminder?.(message.chatType)
    if (reminder !== undefined) this.options.imp.tracks.setReminder?.(impAppId, track.trackId, reminder)
    this.sessions.upsert({
      appId: this.options.appId,
      chatId: message.chatId,
      chatType: message.chatType,
      label,
      impAppId,
      impTrackId: track.trackId,
      ...(message.chatType === 'p2p' ? { userId: message.senderId } : {}),
      ...(message.senderName === undefined ? {} : { userName: message.senderName }),
    })
    return { appId: impAppId, trackId: track.trackId }
  }

  dispose(): void {}

  /** Channel label: group → real group name; direct → peer name; if neither is available, fall back to the chatId suffix (affects the title only). */
  private readonly nameCache = new Map<string, string | undefined>()
  private readonly memberCache = new Map<string, Map<string, string>>()
  /** Chats whose group name has been checked since this load: each group is checked once, avoiding an API call per message. */
  private readonly labelledChats = new Set<string>()

  /** Directory names cached by open_id; failures are cached too, avoiding an API call per message. */
  /**
   * Speaker name: try the directory first (may need extra permissions), then fall back to the **chat member API** —
   * the latter needs only im:chat.members:read and works for both direct and group chats in practice.
   */
  /**
   * Speaker name, cached by identity key (`union_id`). Two sources, cheapest first:
   * the directory (needs contact permission, keyed by per-app `open_id`), then the chat
   * member list (needs only `im:chat.members:read`, keyed by `union_id`).
   */
  private async userNameOf(message: LarkInboundMessage): Promise<string | undefined> {
    const key = message.senderId
    if (this.nameCache.has(key)) return this.nameCache.get(key)
    let name: string | undefined
    const openId = message.senderOpenId
    if (openId !== undefined) {
      try {
        name = await this.options.userName?.(openId)
      } catch {
        name = undefined
      }
    }
    if (name === undefined || name === '') {
      try {
        const members = this.memberCache.get(message.chatId) ?? await this.options.chatMembers?.(message.chatId)
        if (members !== undefined) {
          this.memberCache.set(message.chatId, members)
          name = members.get(key)
        }
      } catch {
        name = undefined
      }
    }
    this.nameCache.set(key, name)
    return name
  }

  private async channelLabel(message: LarkInboundMessage): Promise<string> {
    if (message.chatType === 'group') {
      const name = await this.options.chatName?.(message.chatId)
      if (name !== undefined && name.trim() !== '') return name.trim()
      return `群 ${message.chatId.slice(-6)}`
    }
    // The direct-chat label is fixed to "单聊": the session title is `assistant name - channel label`, and a chat_id suffix is both hard to read and meaningless.
    return '单聊'
  }

  /**
   * Fill in `<assistant bot>` / `<assistant owner>` (design doc §6.3.1).
   *
   * - `bot` = Feishu appId: assistants created earlier have this empty; fill it in when binding;
   * - `owner` = "Feishu username (open_id)": the shared-library account (`shared-account`) is not the owner, so overwrite it with the real person.
   *
   * Only writes owner when a name is available; otherwise keep the original value rather than writing half an identity.
   */
  /**
   * Refresh channel labels on load (the user may have renamed a group in Feishu).
   *
   * - Group chats: fetch the group name again; if it changed, relabel + retitle so issue/session titles follow;
   * - Direct chats: old data may be "单聊 ab12cd"; converge it to "单聊".
   *
   * Writes to disk only when the label really changed; returns the number of changes (the caller only logs it).
   */
  async refreshChannelLabels(): Promise<number> {
    let changed = 0
    for (const session of this.sessions.list(this.options.appId)) {
      if (await this.syncChatLabel(session)) changed += 1
    }
    return changed
  }

  /**
   * Check one session's channel label; when it changed, sync three places: the track (`imp-tracks.json`), the issue title, and the session store.
   *
   * The group name may have changed while the plugin was stopped: besides refreshing on load, **each group is checked again on its first message after this load**
   * (see `ingest`), so "renamed but the API had not returned the new name at load" still gets corrected.
   *
   * @returns Whether anything changed.
   */
  private async syncChatLabel(session: LarkSession): Promise<boolean> {
    const tracks = this.options.imp.tracks
    // The direct-chat peer name may not be persisted (early binding or dev injection): fill it in so user= has "id name".
    if (session.chatType === 'p2p' && (session.userName === undefined || session.userName.trim() === '')) {
      const peer = [...(await this.options.chatMembers?.(session.chatId) ?? new Map<string, string>()).entries()][0]
      if (peer !== undefined) {
        this.sessions.upsert({
          appId: session.appId,
          chatId: session.chatId,
          chatType: session.chatType,
          label: session.label,
          impAppId: session.impAppId,
          impTrackId: session.impTrackId,
          userId: peer[0],
          userName: peer[1],
        })
        this.log('info', 'channel-renamed-peer', `${session.chatId}: ${peer[0]} → ${peer[1]}`)
      }
    }
    const label = session.chatType === 'group'
      ? (await this.options.chatName?.(session.chatId))?.trim()
      : '单聊'
    if (label === undefined || label === '') return false
    if (label === session.label) {
      // Retitle even when the label is unchanged: the previous retitle may have failed (issue not ready yet, API flapping),
      // and calling it only when "the label changed" would leave the title unfixable forever.
      await this.retitleQuietly(session)
      return false
    }
    tracks.relabel(session.impAppId, session.impTrackId, label)
    await this.retitleQuietly(session, label)
    this.sessions.upsert({
      appId: session.appId,
      chatId: session.chatId,
      chatType: session.chatType,
      label,
      impAppId: session.impAppId,
      impTrackId: session.impTrackId,
      ...(session.userId === undefined ? {} : { userId: session.userId }),
      ...(session.userName === undefined ? {} : { userName: session.userName }),
    })
    this.log('info', 'channel-relabelled', `${session.chatId}: ${session.label} → ${label}`)
    return true
  }

  /**
   * Rewrite the issue / session title; failures are only logged (they do not block channel sync).
   *
   * Idempotent: also called when the label is unchanged, to repair a title whose previous write failed.
   *
   * @param session - Target session.
   * @param label - New label (omitted means reuse the persisted one).
   */
  private async retitleQuietly(session: LarkSession, label?: string): Promise<void> {
    const tracks = this.options.imp.tracks
    const result = await tracks.retitle(session.impAppId, session.impTrackId)
      .catch(error => ({ ok: false as const, error: error instanceof Error ? error.message : String(error) }))
    if (result.ok) {
      this.log('info', 'channel-retitled', `${session.chatId}: ${label ?? session.label}`)
      return
    }
    this.log('warn', 'channel-retitle-failed', `${session.chatId}: ${String(result.error ?? 'unknown')}`)
  }

  /**
   * Fill in `<assistant bot>` / `<assistant owner>` (design doc §6.3.1).
   *
   * - `bot` = Feishu appId;
   * - `owner` = the **stable** owner identity: the peer in a direct chat, the group owner in a group (not "whoever spoke last").
   *   `overwrite` corrects the shared-library account name written earlier (`shared-account`).
   */
  private async bindIdentity(impAppId: string, message: LarkInboundMessage): Promise<void> {
    const apps = this.options.imp.apps
    await apps.setBot?.(impAppId, this.options.appId).catch(() => undefined)
    await this.bindOwner(impAppId, message.senderId, message)
  }

  /**
   * Bind the bot id when the assistant is created or loaded.
   *
   * The owner is deliberately NOT read from the app-owner API: it only returns a
   * per-app open_id, which is a different key space from the union_id used
   * everywhere else. Binding it would make the owner flip between two id types
   * depending on which path ran last. The owner is bound from a message sender
   * instead (see bindIdentity), which always carries a union_id.
   */
  async syncAssistantIdentity(impAppId: string): Promise<{ bot?: string }> {
    const bot = await this.options.botInfo?.() ?? {}
    if (bot.openId !== undefined) await this.options.imp.apps.setBot?.(impAppId, bot.openId).catch(() => undefined)
    this.log('info', 'assistant-identity', `${impAppId}: bot=${bot.openId ?? '-'}`)
    return bot.openId === undefined ? {} : { bot: bot.openId }
  }

  /**
   * Whether this message was sent by us.
   *
   * Identify ourselves by `sender_type === 'bot'` plus our own bot `open_id`; open_id is fetched only once on first use
   * (`/bot/v3/info`), and if unavailable it degrades to "no filtering" — better to process one extra message than to swallow a user message
   * because the API flapped.
   */
  private async isOwnMessage(message: LarkInboundMessage): Promise<boolean> {
    if (message.senderType !== 'bot') return false
    const ownId = await this.ownBotOpenId()
    return ownId !== undefined && message.senderOpenId === ownId
  }

  private async ownBotOpenId(): Promise<string | undefined> {
    if (this.ownBotIdResolved) return this.ownBotId
    this.ownBotIdResolved = true
    try {
      const bot = await this.options.botInfo?.() ?? {}
      this.ownBotId = bot.openId
    } catch (error) {
      this.log('warn', 'bot-identity-unavailable', error instanceof Error ? error.message : String(error))
    }
    return this.ownBotId
  }

  /**
   * Write `<assistant owner="Name (union_id)">`. The id is the identity key and must
   * match the sender key of every message and the member list; the name is display only.
   * Never writes an empty owner: fall back to the bare id when the name is unknown.
   */
  private async bindOwner(
    impAppId: string,
    senderKey: string,
    message?: LarkInboundMessage,
  ): Promise<void> {
    const name = message?.senderName?.trim() ?? (message === undefined ? undefined : await this.userNameOf(message))
    const owner = name === undefined || name.trim() === '' ? senderKey : `${name.trim()} (${senderKey})`
    await this.options.imp.apps.setOwner?.(impAppId, owner, { overwrite: true }).catch(() => undefined)
  }

  /**
   * Card callback → imp interaction bridge (§7.5): lark only translates "card → answer" and keeps no state itself.
   * Returns a result card for the WS callback to update in place.
   */
  /**
   * Card callback: returns **{ toast, card: { type: 'raw', data } }**.
   *
   * Feishu only accepts this wrapper: returning the card itself as the response body is ignored (card unchanged, buttons do not disappear),
   * which was exactly why "click does nothing" happened before (see docs/dm-assistant-report.md pitfall #4).
   */
  async handleCardAction(raw: unknown): Promise<Record<string, unknown> | undefined> {
    // Temporary diagnostics: log the raw callback in one line to confirm whether "submit" fires and what it contains.
    try {
      this.log('info', 'card-raw', JSON.stringify(raw).slice(0, 1200))
    } catch {
      this.log('warn', 'card-raw', '(unserializable)')
    }
    const parsedRaw = parseCardAction(raw)
    let parsed = parsedRaw
    if (parsed.kind === 'unknown') {
      this.log('warn', 'card-unknown', String((raw as { action?: { value?: unknown } })?.action?.value))
      return undefined
    }

    const interactions = this.options.imp.interactions
    if (interactions === undefined) {
      return cardResponse('⚠️ 未接交互桥', ['imp 未提供 interactions，答复无法回传。'])
    }
    // 2.0 buttons/submits all put interactionId in `behaviors.value`, so it is always present after decoding the callback.
    const interactionId = parsed.interactionId
    if (interactionId === undefined) {
      return cardResponse('⚠️ 卡片过期', ['这张卡片没有关联的交互，可能已关闭。'])
    }

    // Multi-select: the client manages checked state and sends `form_value` (`chk_<index>`) all at once on submit;
    // translate it back to option labels here before answering the interaction.
    if (parsed.kind === 'pick' && parsed.submit === true) {
      const question = this.questions.get(interactionId)
      if (question === undefined) return cardResponse('⚠️ 卡片过期', ['这张卡片没有关联的交互，可能已关闭。'])
      const selected = new Set<string>()
      for (const [key, value] of Object.entries(parsed.formValues ?? {})) {
        if (value !== true || !key.startsWith('chk_')) continue
        const option = question.options[Number(key.slice(4))]
        if (option !== undefined) selected.add(option.label)
      }
      const outcome = await interactions.answer({ interactionId, selected: [...selected] })
      this.log('info', 'card-answered', `pick ${interactionId} → ${outcome}`)
      this.questions.delete(interactionId)
      if (outcome !== 'answered') return cardResponse('⚠️ 已过期', [`答复未生效（${outcome}）。`])
      return cardResponse('✅ 已收到', selected.size === 0 ? ['已收到。'] : [`选择：${[...selected].join('、')}`])
    }

    const outcome = parsed.kind === 'approve'
      ? await interactions.answer({ interactionId, approved: parsed.decision !== 'reject' })
      : await interactions.answer({
          interactionId,
          ...answerOf(parsed),
        })
    this.log('info', 'card-answered', `${parsed.kind} ${parsed.interactionId} → ${outcome}`)

    if (outcome !== 'answered') {
      return cardResponse('⚠️ 已过期', [`答复未生效（${outcome}）。`])
    }
    const lines: string[] = []
    if (parsed.kind === 'approve') lines.push(`决定：${parsed.decision ?? 'reject'}`)
    if (parsed.kind === 'pick') {
      if (parsed.choice !== undefined) lines.push(`选择：${parsed.choice}`)
      if (parsed.custom !== undefined) lines.push(`自定义：${parsed.custom}`)
      if (parsed.choices.length > 0) lines.push(`选择：${parsed.choices.join('、')}`)
    }
    return cardResponse('✅ 已收到', lines.length === 0 ? ['已收到。'] : lines)
  }

  /** Remember the question card just sent: multi-select submit must map `chk_<index>` back to option labels. */
  rememberQuestion(input: QuestionCardInput): void {
    this.questions.set(input.interactionId, input)
  }

  /** Sent question cards (by interactionId); card callbacks only carry chk indices. */
  private readonly questions = new Map<string, QuestionCardInput>()

  private log(level: 'info' | 'warn', event: string, detail: string): void {
    this.options.log?.(level, event, detail)
  }
}

/**
 * Response envelope for card callbacks: Feishu requires `{ toast, card: { type: 'raw', data } }`;
 * returning only the card itself does not update (click does nothing, buttons do not disappear).
 */
function cardResponse(title: string, lines: readonly string[]): Record<string, unknown> {
  const text = title.replace(/^[^\p{L}\p{N}]+/u, '').trim()
  return {
    toast: { type: 'success', content: text === '' ? '已收到' : text },
    card: { type: 'raw', data: answeredCard({ title, lines }) },
  }
}

/** Answer for a question card: option labels go in `selected`; free text goes in `answer` (DSH maps it to custom). */
function answerOf(parsed: ReturnType<typeof parseCardAction>): { answer?: string; selected?: string[] } {
  const selected = [...parsed.choices]
  if (parsed.custom !== undefined) {
    return {
      ...(selected.length === 0 ? {} : { selected }),
      answer: parsed.custom,
    }
  }
  if (selected.length > 0) return { selected }
  return parsed.choice === undefined ? {} : { answer: parsed.choice }
}
