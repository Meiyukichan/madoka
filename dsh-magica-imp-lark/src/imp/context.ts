/**
 * lark 的自定义上下文（§6.4）：单聊 / 群聊各注册一个 `imp.contexts` 条目。
 *
 * imp 负责包 `<imp_lark_context_<id>>`、转义、限深与截断，并在会话出现/压缩后重投；
 * lark 只给数据节点，**不再直接往会话里 inject**。
 *
 * @module dsh-magica-imp-lark/imp/context
 */
export interface LarkXmlNode {
  readonly tag: string
  readonly attrs?: Readonly<Record<string, string>>
  readonly text?: string
  readonly lines?: readonly string[]
  /** 子节点（imp 限制深度 ≤2，<lark_group> → <addressed> 这种刚好一层）。 */
  readonly children?: readonly LarkXmlNode[]
}

export interface LarkContextChat {
  readonly chatId: string
  readonly chatType: 'p2p' | 'group'
  readonly label: string
  readonly userName?: string
  readonly userId?: string
}

/**
 * 单聊上下文：对端身份 + 语气。
 *
 * 不再套一层 `<lark_dm>`：imp 已经用 `<imp_lark_context_dm>` 包好了，再包一层是冗余。
 * 直接给一个带属性的节点：`user` 是完整「id name」（对上评论里的发言人），正文只写名字。
 * 「派子 issue」「别回答私密问题」两条归 protocol / 平台语义，这里不重复。
 */
export function buildDmContext(chat: LarkContextChat): readonly LarkXmlNode[] {
  const name = chat.userName?.trim() ?? ''
  const id = chat.userId?.trim() ?? ''
  const who = name !== '' ? name : id === '' ? 'the user' : id
  const user = name !== '' && id !== '' ? `${id} ${name}` : who
  return [{
    tag: 'lark_direct_message',
    attrs: { chat_id: chat.chatId, user },
    // 只说事实：这一轮在跟谁单聊。语气与篇幅归 persona（每个助手不一样）和 protocol，不在这写死。
    text: `You are in a direct message with ${who}.`,
  }]
}

/**
 * 群聊上下文：群标识 + 群内行为。
 *
 * 子标签与 WeLink 的 `<group_chat>` 一一对应（frequency / addressed / not_addressed / urgent / noise），
 * 内容精简到各自一句：飞书这边一条消息就是一条评论，频率只需提醒"会一条条连续进来"。
 */
export function buildGroupContext(chat: LarkContextChat): readonly LarkXmlNode[] {
  return [{
    tag: 'lark_group',
    attrs: { chat_id: chat.chatId, name: chat.label },
    children: [
      { tag: 'context', text: 'You are in a group chat with several members; group messages are not private.' },
      { tag: 'frequency', attrs: { hint: 'messages arrive one at a time and can come fast' } },
      { tag: 'addressed', text: 'A message that @-mentions you is definitely for you: answer it.' },
      { tag: 'not_addressed', text: 'Without a mention it is usually chatter or context between members: read it, but reply only when needed.' },
      { tag: 'urgent', text: 'If someone is clearly in a hurry, send a short progress line first, then finish and send the conclusion.' },
      { tag: 'noise', text: 'Never treat group chatter as tasks.' },
      // 群里可能还有别的助手 App：允许私聊互通，但先要 main issue id，再在对方 issue 上用 assigner 评论对齐。
      { tag: 'peers', text: 'Other assistant apps may share this group. You may DM them, but ask for their main issue id first; align in private by commenting there with role=assigner.' },
    ],
  }]
}

export function buildLarkContext(chat: LarkContextChat): readonly LarkXmlNode[] {
  return chat.chatType === 'group' ? buildGroupContext(chat) : buildDmContext(chat)
}

/** imp 的 section 名（与 `customContextSectionOf('lark', id)` 一致）。 */
export function larkContextSection(id: 'dm' | 'group', label = 'lark'): string {
  return `imp-${label}-context-${id}`
}

export interface LarkContextRegistryFace {
  register(registration: {
    readonly id: string
    readonly position?: 'before' | 'after'
    readonly order?: number
    readonly name?: string
    readonly templates?: readonly string[]
    readonly render: (input: {
      readonly app: { readonly appId: string }
      readonly track: { readonly trackId: string }
      readonly issueId: string
      readonly now: number
    }) => readonly LarkXmlNode[] | undefined
  }): () => void
}

export interface RegisterLarkContextsOptions {
  readonly contexts: LarkContextRegistryFace
  /** 按 trackId 反查本机会话（chatId / chatType / 名字）。 */
  readonly chatOfTrack: (trackId: string) => LarkContextChat | undefined
  readonly label?: string
  readonly templates?: readonly string[]
  readonly log?: (level: 'info' | 'warn', event: string, detail: string) => void
}

/**
 * 注册 dm / group 两个 after 上下文；返回合并后的注销函数（进 `ctx.effect`）。
 * 渲染时按 trackId 反查会话，查不到就这一轮不渲染。
 */
export function registerLarkContexts(options: RegisterLarkContextsOptions): () => void {
  const label = options.label ?? 'lark'
  const disposers: Array<() => void> = []
  for (const id of ['dm', 'group'] as const) {
    const dispose = options.contexts.register({
      id,
      position: 'after',
      name: larkContextSection(id, label),
      ...(options.templates === undefined ? {} : { templates: options.templates }),
      render: input => {
        const chat = options.chatOfTrack(input.track.trackId)
        if (chat === undefined) return undefined
        if (id === 'dm' && chat.chatType !== 'p2p') return undefined
        if (id === 'group' && chat.chatType !== 'group') return undefined
        return id === 'dm' ? buildDmContext(chat) : buildGroupContext(chat)
      },
    })
    disposers.push(dispose)
  }
  options.log?.('info', 'lark-contexts-registered', `${label}: dm, group`)
  return () => {
    for (const dispose of disposers) dispose()
  }
}
