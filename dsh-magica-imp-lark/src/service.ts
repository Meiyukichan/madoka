/**
 * Lark 服务：把飞书事件接到 imp 抽象上。
 *
 * 一个飞书 bot = 一个 imp app；一个 chat_id = 一个 imp track。
 * issue / 评论 / 附件 / 交互全在 imp，lark 只做「平台收发 + 身份映射」。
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
 * imp 的能力面：**只从 SDK 取**，本包不再手抄一份。
 *
 * 手抄的代价是签名漂移不会有任何编译错误，只能等运行时静默降级；改成 `import type`
 * 之后，imp 一改签名这里就编译不过。
 */
export type { ImpInteractionFace } from '@meiyukichan/dsh-magica-imp'
export type ImpFace = ImpService

export interface LarkServiceOptions {
  readonly appId: string
  readonly botName: string
  readonly templateId: string
  /** imp 的模板 label（出向按它投递）；缺省 lark。 */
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
   * 用户是否已确认「空 allowlist = 任意飞书用户都能驱动本机 Agent」。
   *
   * 空名单且未确认时入站消息一律拒绝（`allowlist-unconfirmed`），避免刚装好的助手在用户
   * 不知情时对全飞书开放；确认后回到「不限制」，群里所有人照常发言。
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
   * 这条频道的提醒设置（周期 / 文案）。建成 track 时写进去，之后按频道生效。
   *
   * 单聊与群聊消息密度差一个量级，所以由调用方按 `chatType` 给不同的周期。
   */
  readonly reminder?: (chatType: LarkChatType) => { readonly every?: number; readonly text?: string } | undefined
  /** 首次为这个 chat 建 imp 助手时用的名字（飞书应用名）。 */
  readonly nameOf?: (appId: string) => string | undefined
  /** 该飞书助手对应的 imp 应用 id（已创建过时）。 */
  readonly impAppIdOf?: (appId: string) => string | undefined
  /** 首次创建 imp 应用后持久化映射。 */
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
  /** 自己的 bot open_id（懒解析一次）；undefined = 还没拿到或拿不到。 */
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
      // 自己发的消息不再回灌：飞书 `group_msg.include_bot:read` 本就不推自己发的，
      // 但历史回填与边界情况可能拿到，这条是双保险。其他机器人的消息照常处理——
      // 同一个群里两个助手要靠它看见对方说了什么。
      if (await this.isOwnMessage(message)) {
        this.log('info', 'message-self-skipped', `${message.chatId} ${message.messageId}`)
        return { ok: true }
      }
      const allowlist = this.options.allowlist?.() ?? []
      // 空名单不等于安全：它意味着「任意飞书用户都能驱动本机 Agent」。在用户明确确认之前
      // 一律不放行，而不是静默开放；确认后回到「不限制」，群里所有人照常发言。
      if (allowlist.length === 0 && !(this.options.allowlistAcknowledged?.() ?? false)) {
        this.log('warn', 'allowlist-unconfirmed', `${message.chatId} sender=${message.senderId}: open mode not acknowledged`)
        return { ok: false, error: 'not-acknowledged' }
      }
      if (allowlist.length > 0 && !allowlist.includes(message.senderId)) {
        this.log('info', 'message-blocked', `${message.chatId} sender=${message.senderId}`)
        return { ok: false, error: 'not-allowed' }
      }
      // 群名可能在插件停着的时候被改过：本次加载后这个群的第一条消息再核对一次
      // （加载那一刻接口未必已经返回新名字）。只对**已存在**的会话做——新建时本来就会查最新群名。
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
      // 身份补齐要放在**每条消息**上：已绑定的老会话不会再走 ensureBinding 的建单分支，
      // 只在建单时补的话，早期写下的共享库账号名（`yukino`）永远改不回来。
      await this.bindIdentity(binding.appId, { ...message, senderName: senderName ?? message.senderName })
      // imp 按 `kind` 区分图片与文件，这里必须带上；以前手写接口允许省略，等于把种类丢了。
      const attachments: { kind: 'image' | 'file'; path: string; name?: string }[] = []
      if (message.attachments.length > 0) {
        this.log('info', 'attachments-received', `${message.chatId}: ${String(message.attachments.length)}`)
      }
      for (const attachment of message.attachments) {
        try {
          // 开发注入的附件直接给本地路径（\key\` 就是路径）；真实消息才走飞书下载。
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
      // imp 的注册表里没有这条频道（被清理过 / 换了宿主进程）：重建频道再投一次。
      // 这样"删掉旧 issue、重新建一个"对 IM 侧是透明的。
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

  /** 找到或创建 chat 的绑定：一个飞书助手 = 一个 imp 应用，一个 chat = 一个 track。 */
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
      // 设定（人格 / 技能）由 imp 持有；这里只给名字，缺省走模板人格。
      const created = await this.options.imp.apps.create({
        name: this.options.nameOf?.(this.options.appId) ?? this.options.botName,
        templateId: this.options.templateId,
        // `<assistant bot="…">` 要能看出是哪个机器人：把飞书 appId 绑上。
        account: { bot: this.options.appId, owner: '' },
      })
      if (!created.ok) throw new Error(`imp app create failed: ${created.error}`)
      impAppId = created.app.appId
      this.options.saveImpAppId?.(this.options.appId, impAppId)
    }

    // 频道标签进 issue 标题（`助手名 - 频道标签`）：群用真群名，单聊用对方名字。
    const label = await this.channelLabel(message)
    const track = this.options.imp.tracks.createTrack(impAppId, { label })
    // 提醒周期按频道落地：单聊稀、群聊密，各配一档。方法本身是可选的（旧宿主没有），
    // 用 `?.` 调用即可退回宿主默认值，不影响消息收发。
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

  /** 频道标签：群 → 真群名；单聊 → 对方名字；都拿不到就退回 chatId 尾号（只影响标题）。 */
  private readonly nameCache = new Map<string, string | undefined>()
  private readonly memberCache = new Map<string, Map<string, string>>()
  /** 本次加载后已经核对过群名的 chat：每个群只查一次，避免每条消息都打接口。 */
  private readonly labelledChats = new Set<string>()

  /** 通讯录名字，按 open_id 缓存；失败也缓存，避免每条消息都打一次接口。 */
  /**
   * 说话人名字：先试通讯录（可能需要额外权限），再退回**会话成员接口**——
   * 后者只要 im:chat.members:read，实测单聊/群聊都能拿到 
ame。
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
    // 单聊标签固定「单聊」：会话标题是 `助手名 - 频道标签`，带 chat_id 尾号既难读也没意义。
    return '单聊'
  }

  /**
   * 补齐 `<assistant bot>` / `<assistant owner>`（设计文档 §6.3.1）。
   *
   * - `bot` = 飞书 appId：早期创建的助手这一栏是空的，绑定时补上；
   * - `owner` = 「飞书用户名 (open_id)」：共享库账号（`yukino`）不是主人，覆写成真人。
   *
   * 只在有名字时写 owner，查不到就保持原值，不写半截身份。
   */
  /**
   * 加载时刷新频道标签（用户可能在飞书里改了群名）。
   *
   * - 群聊：重新查群名，变了就 relabel + retitle，让 issue/会话标题跟着变；
   * - 单聊：旧数据可能是「单聊 ab12cd」，统一收敛成「单聊」。
   *
   * 只在标签真的变了时写盘，返回改动条数（调用方只记日志）。
   */
  async refreshChannelLabels(): Promise<number> {
    let changed = 0
    for (const session of this.sessions.list(this.options.appId)) {
      if (await this.syncChatLabel(session)) changed += 1
    }
    return changed
  }

  /**
   * 核对一个会话的频道标签，变了就同步三处：track（`imp-tracks.json`）、issue 标题、会话存储。
   *
   * 群名可能在插件停着的时候被改过：加载时刷一遍之外，**每个群在本次加载后收到第一条消息时**
   * 再核对一次（见 `ingest`），这样"改了名但加载时接口还没返回新名字"也能纠正过来。
   *
   * @returns 是否发生了改动。
   */
  private async syncChatLabel(session: LarkSession): Promise<boolean> {
    const tracks = this.options.imp.tracks
    // 单聊的名字可能没落盘（早期绑定或 dev 注入）：顺手补上，user= 才有 id name。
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
      // 标签没变也要补一次标题：上一次 retitle 可能失败过（issue 还没建好、接口抖动），
      // 只在「标签变了」时才调的话，标题就永远修不回来了。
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
   * 重写 issue / 会话标题，失败只记日志（不拦频道同步）。
   *
   * 幂等：标签没变时也会调用，用来修「上一次没写成功」的标题。
   *
   * @param session - 目标会话。
   * @param label - 新标签（省略表示沿用已落盘的那份）。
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
   * 补齐 `<assistant bot>` / `<assistant owner>`（设计文档 §6.3.1）。
   *
   * - `bot` = 飞书 appId；
   * - `owner` = **稳定的**主人身份：单聊是对端本人，群聊是群主（不是"谁最后发言"）。
   *   `overwrite` 用来纠正早期写下的共享库账号名（`yukino`）。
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
   * 这条消息是不是自己发的。
   *
   * 认自己靠 `sender_type === 'bot'` 加上自己的 bot `open_id`；open_id 只在第一次用时
   * 取一次（`/bot/v3/info`），拿不到就退化成「不过滤」——宁可多处理一条，也不要因为
   * 接口抖动把用户的消息吞掉。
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
   * 卡片回调 → imp 的交互桥（§7.5）：lark 只翻译「卡片 → 答复」，不自己存状态。
   * 返回一张结果卡，交给 WS 回调原地更新。
   */
  /**
   * 卡片回调：返回 **{ toast, card: { type: 'raw', data } }**。
   *
   * 飞书只认这个包装：直接把卡片当响应体会被忽略（卡片不变、按钮不消失），
   * 这正是之前「点了没反应」的原因（见 docs/dm-assistant-report.md 踩坑 #4）。
   */
  async handleCardAction(raw: unknown): Promise<Record<string, unknown> | undefined> {
    // 临时定位：把原始回调落一行，确认「提交」到底有没有回调、里面有什么。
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
    // 2.0 的按钮/提交都把 interactionId 放在 `behaviors.value` 里，回调解码后一定有。
    const interactionId = parsed.interactionId
    if (interactionId === undefined) {
      return cardResponse('⚠️ 卡片过期', ['这张卡片没有关联的交互，可能已关闭。'])
    }

    // 多选：客户端管勾选态，提交时一次性回传 `form_value`（`chk_<index>`），
    // 这里把它翻译回选项文字再答复交互。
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

  /** 记下刚发出去的提问卡：多选提交时要把 `chk_<index>` 翻回选项文字。 */
  rememberQuestion(input: QuestionCardInput): void {
    this.questions.set(input.interactionId, input)
  }

  /** 已发出的提问卡（按 interactionId）；卡片回调里只带 chk 序号。 */
  private readonly questions = new Map<string, QuestionCardInput>()

  private log(level: 'info' | 'warn', event: string, detail: string): void {
    this.options.log?.(level, event, detail)
  }
}

/**
 * 卡片回调的响应信封：飞书要求 `{ toast, card: { type: 'raw', data } }`，
 * 只返回卡片本体不会更新（点了没反应、按钮不消失）。
 */
function cardResponse(title: string, lines: readonly string[]): Record<string, unknown> {
  const text = title.replace(/^[^\p{L}\p{N}]+/u, '').trim()
  return {
    toast: { type: 'success', content: text === '' ? '已收到' : text },
    card: { type: 'raw', data: answeredCard({ title, lines }) },
  }
}

/** 提问卡片的答复：选项标签给 `selected`，自由文本给 `answer`（DSH 映射到 custom）。 */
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
