/**
 * Lark 服务：把飞书事件接到 imp 抽象上。
 *
 * 一个飞书 bot = 一个 imp app；一个 chat_id = 一个 imp track。
 * issue / 评论 / 附件 / 交互全在 imp，lark 只做「平台收发 + 身份映射」。
 *
 * @module dsh-magica-imp-lark/service
 */
import type { LarkInboundMessage } from './lark/normalize.ts'
import type { LarkOutbound } from './lark/outbound.ts'
import { answeredCard, questionCard, type QuestionCardInput } from './lark/cards.ts'
import { parseCardAction } from './imp/interactions.ts'
import { SessionStore } from './store/sessions.ts'

export interface ImpInteractionFace {
  answer(input: {
    interactionId: string
    approved?: boolean
    answer?: string
    selected?: readonly string[]
  }): Promise<'answered' | 'not-found' | 'invalid'>
  cancel(interactionId: string): Promise<'cancelled' | 'not-found'>
}

export interface ImpFace {
  readonly apps: {
    create(input: {
      name: string
      templateId: string
      persona?: string
      /** `<assistant bot="…">` 用的机器人身份：接入插件传平台侧 id。 */
      account: { bot: string; owner: string }
    }): Promise<{ ok: true; app: { appId: string } } | { ok: false; error: string }>
    /** 补齐 `<assistant bot>`：早期创建的助手没有这一栏，绑定时补上。 */
    setBot?(appId: string, bot: string): Promise<void>
    /** 绑定主人：IM 里是「飞书用户名 (open_id)」；`overwrite` 用来纠正旧的共享库账号名。 */
    setOwner?(appId: string, owner: string, options?: { overwrite?: boolean }): Promise<void>
    /** 读助手设定（名字 / 人格 / 技能），设置面板回填用。 */
    readProfile?(appId: string): { name: string; persona: string; skills: readonly { name: string; description: string }[] } | undefined
    /** 改助手设定。 */
    updateProfile?(appId: string, patch: {
      name?: string
      persona?: string
      skills?: readonly { name: string; description: string }[]
    }): Promise<{ ok: boolean; error?: string }>
  }
  readonly tracks: {
    createTrack(appId: string, input: { label: string }): { trackId: string }
    /** 读频道游标（`lastMsgAt`），补历史时当起点。 */
    getTrack(appId: string, trackId: string): { trackId: string; lastMsgAt?: number } | undefined
    /** 只改频道标签（不动 issue）。 */
    relabel(appId: string, trackId: string, label: string): void
    /** 用 `助手名 - 频道标签` 重写 issue 标题。 */
    retitle(appId: string, trackId: string): Promise<{ ok: boolean; error?: string }>
  }
  readonly messages: {
    send(input: {
      appId: string
      trackId: string
      author: { account: string; displayName?: string }
      text?: string
      attachments?: readonly { path: string; name?: string }[]
      msgId?: string
      /** 平台时间戳（毫秒）：去重游标与历史回填都用它。 */
      at?: number
    }): Promise<{ ok: boolean; duplicate?: boolean; warnings?: readonly string[] }>
    onResponse(
      label: string,
      deliver: (
        message: { text: string; attachments?: readonly string[] },
        route?: { label: string; appId: string; trackId: string },
      ) => Promise<{ ok: boolean; deliveredTo?: string; error?: string }> | { ok: boolean; deliveredTo?: string; error?: string },
    ): () => void
  }
  readonly interactions?: ImpInteractionFace
}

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
  /** 白名单（空数组=不限制）；命中后只处理这些 open_id。 */
  readonly allowlist?: () => readonly string[]
  /** 群名（只影响 issue 标题；拿不到就算了）。 */
  readonly chatName?: (chatId: string) => Promise<string | undefined>
  /** 机器人身份（/bot/v3/info）。 */
  readonly botInfo?: () => Promise<{ openId?: string; name?: string }>
  /** 应用所有者 open_id（需要应用管理权限；拿不到返回 undefined）。 */
  readonly appOwner?: () => Promise<string | undefined>
  /** 发消息的人的名字（通讯录，权限常缺）；拿不到就退回 open_id。 */
  readonly userName?: (openId: string) => Promise<string | undefined>
  /** 群/单聊成员名（im:chat.members:read 就够）；通讯录不可用时用它兜底。 */
  readonly chatMembers?: (chatId: string) => Promise<Map<string, string>>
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

  constructor(options: LarkServiceOptions) {
    this.options = options
    this.sessions = options.sessions
  }

  async ingest(message: LarkInboundMessage): Promise<IngestResult> {
    try {
      await this.sessions.ready()
      const allowlist = this.options.allowlist?.() ?? []
      if (allowlist.length > 0 && !allowlist.includes(message.senderId)) {
        this.log('info', 'message-blocked', `${message.chatId} sender=${message.senderId}`)
        return { ok: false, error: 'not-allowed' }
      }
      const binding = await this.ensureBinding(message)

      // 评论正文要用「名字 id」：名字来自通讯录（拿不到就退回 open_id）。
      const senderName = message.senderName?.trim() ?? await this.userNameOf(message.senderId, message.chatId)
      // 身份补齐要放在**每条消息**上：已绑定的老会话不会再走 ensureBinding 的建单分支，
      // 只在建单时补的话，早期写下的共享库账号名（`yukino`）永远改不回来。
      await this.bindIdentity(binding.appId, { ...message, senderName: senderName ?? message.senderName })
      const attachments: { path: string; name?: string }[] = []
      if (message.attachments.length > 0) {
        this.log('info', 'attachments-received', `${message.chatId}: ${String(message.attachments.length)}`)
      }
      for (const attachment of message.attachments) {
        try {
          // 开发注入的附件直接给本地路径（\key\` 就是路径）；真实消息才走飞书下载。
          const localPath = (attachment as { path?: string }).path
          if (localPath !== undefined) {
            attachments.push({ path: localPath, ...(attachment.name === undefined ? {} : { name: attachment.name }) })
            continue
          }
          const saved = await this.options.attachments({
            chatId: message.chatId,
            messageId: message.messageId,
            key: attachment.key,
            kind: attachment.kind,
            ...(attachment.name === undefined ? {} : { name: attachment.name }),
          })
          attachments.push({ path: saved.path, ...(attachment.name === undefined ? {} : { name: attachment.name }) })
        } catch (error) {
          this.log('warn', 'attachment-failed', error instanceof Error ? error.message : String(error))
        }
      }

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
        return {
          ok: result.ok,
          appId: recreated.appId,
          trackId: recreated.trackId,
          ...(result.duplicate === true ? { duplicate: true } : {}),
          ...(result.error === undefined ? {} : { error: result.error }),
        }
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

  /** 通讯录名字，按 open_id 缓存；失败也缓存，避免每条消息都打一次接口。 */
  /**
   * 说话人名字：先试通讯录（可能需要额外权限），再退回**会话成员接口**——
   * 后者只要 im:chat.members:read，实测单聊/群聊都能拿到 
ame。
   */
  private async userNameOf(openId: string, chatId: string): Promise<string | undefined> {
    if (this.nameCache.has(openId)) return this.nameCache.get(openId)
    let name: string | undefined
    try {
      name = await this.options.userName?.(openId)
    } catch {
      name = undefined
    }
    if (name === undefined || name === '') {
      try {
        const members = this.memberCache.get(chatId) ?? await this.options.chatMembers?.(chatId)
        if (members !== undefined) {
          this.memberCache.set(chatId, members)
          name = members.get(openId)
        }
      } catch {
        name = undefined
      }
    }
    this.nameCache.set(openId, name)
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
    const tracks = this.options.imp.tracks
    let changed = 0
    for (const session of this.sessions.list(this.options.appId)) {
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
      if (label === undefined || label === '' || label === session.label) continue
      tracks.relabel(session.impAppId, session.impTrackId, label)
      await tracks.retitle(session.impAppId, session.impTrackId).catch(() => undefined)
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
      changed += 1
      this.log('info', 'channel-relabelled', `${session.chatId}: ${session.label} → ${label}`)
    }
    return changed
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
    await this.bindOwner(impAppId, message.senderId, message.chatId, message.senderName)
  }

  /**
   * 建助手/加载时把平台侧身份一次性写进 imp（不依赖任何一条消息）：
   * - ot = 机器人 open_id（/bot/v3/info，人人可调）；
   * - owner = 应用所有者（/application/v6/applications/:id，需要 pplication:application:self_manage；
   *   没开权限时拿不到，留给首条消息的发送者兜底）。
   */
  async syncAssistantIdentity(impAppId: string): Promise<{ bot?: string; owner?: string }> {
    const bot = await this.options.botInfo?.() ?? {}
    if (bot.openId !== undefined) await this.options.imp.apps.setBot?.(impAppId, bot.openId).catch(() => undefined)
    const ownerId = await this.options.appOwner?.()
    if (ownerId !== undefined) await this.bindOwner(impAppId, ownerId, '')
    this.log('info', 'assistant-identity', `${impAppId}: bot=${bot.openId ?? '-'} owner=${ownerId ?? '-'}`)
    return { ...(bot.openId === undefined ? {} : { bot: bot.openId }), ...(ownerId === undefined ? {} : { owner: ownerId }) }
  }

  /** 写 `<assistant owner="名字 (open_id)">`；名字查不到就只写 id，绝不写空。 */
  private async bindOwner(
    impAppId: string,
    openId: string,
    chatId: string,
    knownName?: string,
  ): Promise<void> {
    const name = knownName?.trim() ?? await this.userNameOf(openId, chatId)
    const owner = name === undefined || name.trim() === '' ? openId : `${name.trim()} (${openId})`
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
    // 1.0 表单提交的回调没有 interaction_id，用 message_id 反查。
    const resolvedId: string | undefined = parsed.interactionId
      ?? (parsed.messageId === undefined ? undefined : this.cards.get(parsed.messageId))
    if (resolvedId === undefined) {
      return cardResponse('⚠️ 卡片过期', ['这张卡片没有关联的交互，可能已关闭。'])
    }
    const interactionId: string = resolvedId

    // 多选：点选项只改选中态并重绘卡片（不答复交互）；点「提交」才真正回填。
    if (parsed.kind === 'pick' && (parsed.toggle !== undefined || parsed.submit === true)) {
      const question = this.questions.get(interactionId)
      if (question === undefined) return cardResponse('⚠️ 卡片过期', ['这张卡片没有关联的交互，可能已关闭。'])
      const selected = new Set(this.selections.get(interactionId) ?? [])
      if (parsed.toggle !== undefined) {
        if (selected.has(parsed.toggle)) selected.delete(parsed.toggle)
        else selected.add(parsed.toggle)
        this.selections.set(interactionId, selected)
      }
      // checker 表单提交：chk_<index>: true → 选项 label。
      for (const [key, value] of Object.entries(parsed.formValues ?? {})) {
        if (value !== true || !key.startsWith('chk_')) continue
        const option = question.options[Number(key.slice(4))]
        if (option !== undefined) selected.add(option.label)
      }
      if (parsed.submit !== true) {
        return {
          toast: { type: 'info', content: selected.size === 0 ? '还未选择' : `已选 ${String(selected.size)} 项` },
          card: { type: 'raw', data: questionCard({ ...question, selected: [...selected] }) },
        }
      }
      const outcome = await interactions.answer({ interactionId, selected: [...selected] })
      this.log('info', 'card-answered', `pick ${interactionId} → ${outcome}`)
      this.questions.delete(interactionId)
      this.selections.delete(interactionId)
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

  /** 记下发出卡片的 message_id，提交回调只能用它对回交互。 */
  rememberCard(messageId: string, interactionId: string): void {
    if (messageId !== '') this.cards.set(messageId, interactionId)
  }

  /** 记下刚发出去的提问卡：多选重绘与提交需要原题面。 */
  rememberQuestion(input: QuestionCardInput): void {
    this.questions.set(input.interactionId, input)
    this.selections.set(input.interactionId, new Set())
  }

  /** 卡片 message_id → interactionId：1.0 表单提交的回调里没有 interaction_id，只能靠它反查。 */
  private readonly cards = new Map<string, string>()
  private readonly questions = new Map<string, QuestionCardInput>()
  private readonly selections = new Map<string, Set<string>>()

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

/** 提问卡片的答复：单选给 `answer`，多选/custom 合并给 `selected`。 */
function answerOf(parsed: ReturnType<typeof parseCardAction>): { answer?: string; selected?: string[] } {
  const selected = [...parsed.choices]
  if (parsed.custom !== undefined) selected.push(parsed.custom)
  if (selected.length > 0) return { selected }
  return parsed.choice === undefined ? {} : { answer: parsed.choice }
}
