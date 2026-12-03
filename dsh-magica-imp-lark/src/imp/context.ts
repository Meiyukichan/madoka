/**
 * lark 的自定义上下文（after）：单聊 / 群聊各一个渲染器。
 *
 * 只依赖自己的会话表；imp 不感知 chatId（渲染时由 lark 按 trackId 反查）。
 *
 * @module dsh-magica-imp-lark/imp/context
 */
export interface LarkXmlNode {
  readonly tag: string
  readonly attrs?: Readonly<Record<string, string>>
  readonly text?: string
  readonly lines?: readonly string[]
}

export interface LarkContextChat {
  readonly chatId: string
  readonly chatType: 'p2p' | 'group'
  readonly label: string
  readonly userName?: string
  readonly userId?: string
}

/** 单聊上下文：对端身份 + 回复规则。 */
export function buildDmContext(chat: LarkContextChat): readonly LarkXmlNode[] {
  const lines = [
    `你在与 ${chat.userName ?? chat.userId ?? '对方'} 的单聊中。`,
    '先给结论，再补最多两句理由；不确定就直说。',
    '需要读文件/跑命令时，派子 issue，不要在这个会话里直接做。',
    '不要回答非主人的私密问题。',
  ]
  return [{ tag: 'lark_dm', attrs: { chat_id: chat.chatId, user: chat.userName ?? chat.userId ?? '' }, lines }]
}

/** 群聊上下文：群标识 + @ 规则。 */
export function buildGroupContext(chat: LarkContextChat): readonly LarkXmlNode[] {
  const lines = [
    `你在群「${chat.label}」中（chat_id=${chat.chatId}）。`,
    '默认只在被 @ 时回复；没有被 @ 就沉默，除非明确被问到。',
    '群里有其他成员，不要泄露私密信息，也不要假设别人知道上下文。',
    '回复简短；需要长内容时给出摘要，细节放到文件或子 issue。',
  ]
  return [{ tag: 'lark_group', attrs: { chat_id: chat.chatId, name: chat.label }, lines }]
}

export function buildLarkContext(chat: LarkContextChat): readonly LarkXmlNode[] {
  return chat.chatType === 'group' ? buildGroupContext(chat) : buildDmContext(chat)
}
