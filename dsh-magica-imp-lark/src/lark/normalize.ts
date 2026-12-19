/**
 * Feishu events → internal message model.
 *
 * Depends only on the event payload itself, with no network or storage access, for easy unit testing.
 *
 * @module dsh-magica-imp-lark/lark/normalize
 */

export type LarkChatType = 'p2p' | 'group'

export interface LarkAttachmentRef {
  readonly kind: 'image' | 'file'
  /** Image's image_key or file's file_key. */
  readonly key: string
  readonly name?: string
}

export interface LarkInboundMessage {
  readonly kind: 'message'
  readonly chatId: string
  readonly chatType: LarkChatType
  readonly messageId: string
  readonly messageType: string
  /**
   * Sender identity key. Prefer `union_id`: it is stable across every app under the
   * same developer, so the same person has the same key in a direct chat, a group chat,
   * and a different bot. `open_id` is per-app and cannot be compared across them.
   */
  readonly senderId: string
  /** Per-app `open_id`, kept only for APIs that require it (contact lookup, @mentions). */
  readonly senderOpenId?: string
  /**
   * Sender type: `user` or `bot`.
   *
   * In event payloads this is `sender.sender_type` with values `user` / `bot` (the history API uses `app`).
   * Used to filter out messages "we sent" — messages from other bots in the same group are still accepted.
   */
  readonly senderType?: 'user' | 'bot'
  readonly senderName?: string
  readonly text: string
  readonly attachments: readonly LarkAttachmentRef[]
  readonly mentions: readonly { readonly key: string; readonly id?: string; readonly name?: string }[]
  /** Platform timestamp (ms); used by history backfill and the dedupe cursor. */
  readonly at?: number
}

export interface LarkMention {
  readonly key?: string
  readonly id?: { readonly open_id?: string }
  readonly name?: string
}

/** Normalize both `@_user_N` and `<at>` to `@name`. */
export function renderMentions(text: string, mentions: readonly LarkMention[] = []): string {
  const nameOf = (key: string): string => {
    const hit = mentions.find(item => item.key === key)
    return hit?.name ?? key
  }
  return text
    .replace(/<at\s+user_id="([^"]*)"\s*>(.*?)<\/at>/g, (_match, _id: string, name: string) => {
      return name === '' ? '@' : `@${name}`
    })
    .replace(/@_user_\d+/g, key => `@${nameOf(key)}`)
}

interface MessagePayload {
  readonly message?: {
    readonly message_id?: string
    readonly chat_id?: string
    readonly chat_type?: string
    readonly message_type?: string
    readonly content?: string
    readonly mentions?: readonly LarkMention[]
    /** Absent from event payloads; the history API uses create_time (millisecond string). */
    readonly create_time?: string
  }
  readonly sender?: {
    readonly sender_id?: { readonly open_id?: string; readonly union_id?: string; readonly user_id?: string }
    /** `user` / `bot` (event payload); the history API gives `user` / `app`. */
    readonly sender_type?: string
  }
}

interface ContentJson {
  readonly text?: string
  readonly title?: string
  readonly content?: readonly (readonly { readonly tag?: string; readonly text?: string; readonly href?: string; readonly image_key?: string }[])[]
  readonly files?: readonly { readonly file_key?: string; readonly file_name?: string }[]
  readonly image_key?: string
  readonly file_key?: string
  readonly file_name?: string
  /** Audio/video duration (ms). */
  readonly duration?: number
}

export function normalizeMessage(payload: MessagePayload): LarkInboundMessage | undefined {
  const message = payload.message
  if (message?.message_id === undefined || message.chat_id === undefined) return undefined
  const chatType: LarkChatType = message.chat_type === 'group' ? 'group' : 'p2p'
  const messageType = message.message_type ?? 'text'
  const content = parseContent(message.content)
  const mentions = message.mentions ?? []
  const senderIds = payload.sender?.sender_id
  const senderOpenId = senderIds?.open_id
  // union_id first: it is the only id that matches across apps and chat types.
  const senderId = senderIds?.union_id ?? senderOpenId ?? senderIds?.user_id ?? 'unknown'

  const at = Number(message.create_time)
  const senderType = senderTypeOf(payload.sender?.sender_type)
  return {
    kind: 'message',
    ...(Number.isFinite(at) && at > 0 ? { at } : {}),
    chatId: message.chat_id,
    chatType,
    messageId: message.message_id,
    messageType,
    senderId,
    ...(senderOpenId === undefined ? {} : { senderOpenId }),
    ...(senderType === undefined ? {} : { senderType }),
    ...(senderNameFromMentions(mentions, senderOpenId ?? senderId) === undefined ? {} : { senderName: senderNameFromMentions(mentions, senderOpenId ?? senderId) }),
    text: textOf(content, messageType, mentions),
    attachments: attachmentsOf(content, messageType),
    mentions: mentions.map(item => ({
      key: item.key ?? '',
      ...(item.id?.open_id === undefined ? {} : { id: item.id.open_id }),
      ...(item.name === undefined ? {} : { name: item.name }),
    })),
  }
}

function senderNameFromMentions(mentions: readonly LarkMention[], senderId: string): string | undefined {
  return mentions.find(item => item.id?.open_id === senderId)?.name
}

function parseContent(content: string | undefined): ContentJson {
  if (content === undefined) return {}
  try {
    return JSON.parse(content) as ContentJson
  } catch {
    return {}
  }
}

/** Audio/video duration suffix: `2000` → ` 2 秒`; empty string when missing or invalid. */
function durationSuffix(duration: number | undefined): string {
  const ms = Number(duration)
  if (!Number.isFinite(ms) || ms <= 0) return ''
  const seconds = Math.round(ms / 1000)
  return seconds < 1 ? '' : ` ${String(seconds)} 秒`
}

function textOf(content: ContentJson, messageType: string, mentions: readonly LarkMention[]): string {
  if (typeof content.text === 'string') return renderMentions(content.text, mentions)
  if (messageType === 'post') {
    const lines: string[] = []
    if (typeof content.title === 'string' && content.title !== '') lines.push(content.title)
    for (const line of content.content ?? []) {
      const parts: string[] = []
      for (const item of line ?? []) {
        if (item.tag === 'text' && item.text !== undefined) parts.push(item.text)
        if (item.tag === 'a' && item.text !== undefined) parts.push(`${item.text}(${item.href ?? ''})`)
      }
      if (parts.length > 0) lines.push(parts.join(''))
    }
    return renderMentions(lines.join('\n'), mentions)
  }
  // Audio/video have no text: leave a one-line note, otherwise the message becomes an empty comment and the model cannot tell the user sent something.
  // The content itself downloads as an attachment and is handled downstream (child issue).
  if (messageType === 'audio') return `[语音${durationSuffix(content.duration)}]`
  if (messageType === 'media') return `[视频${durationSuffix(content.duration)}]`
  if (typeof content.title === 'string') return renderMentions(content.title, mentions)
  return ''
}

function senderTypeOf(raw: string | undefined): 'user' | 'bot' | undefined {
  // Event payloads use `user` / `bot`; the history API uses `user` / `app`. Both sources normalize here.
  if (raw === 'user') return 'user'
  if (raw === 'bot' || raw === 'app') return 'bot'
  return undefined
}

function attachmentsOf(content: ContentJson, messageType: string): readonly LarkAttachmentRef[] {
  const result: LarkAttachmentRef[] = []
  if (messageType === 'image' && typeof content.image_key === 'string') {
    result.push({ kind: 'image', key: content.image_key })
  }
  if (messageType === 'file' && typeof content.file_key === 'string') {
    result.push({ kind: 'file', key: content.file_key, ...(content.file_name === undefined ? {} : { name: content.file_name }) })
  }
  if (messageType === 'audio' && typeof content.file_key === 'string') {
    // Audio recorded by the Feishu client is opus; without a name the downloader falls back to the bare file_key (no extension),
    // so downstream cannot tell what file it is. Give it an explicit name here.
    result.push({ kind: 'file', key: content.file_key, name: 'voice.opus' })
  }
  if (messageType === 'media') {
    if (typeof content.file_key === 'string') {
      result.push({ kind: 'file', key: content.file_key, name: content.file_name ?? 'video.mp4' })
    }
    // The cover is an image resource the model can view directly, so include it too.
    if (typeof content.image_key === 'string') result.push({ kind: 'image', key: content.image_key })
  }
  if (messageType === 'post') {
    for (const line of content.content ?? []) {
      for (const item of line ?? []) {
        if (item.tag === 'img' && item.image_key !== undefined) result.push({ kind: 'image', key: item.image_key })
      }
    }
    for (const file of content.files ?? []) {
      if (file.file_key !== undefined) result.push({ kind: 'file', key: file.file_key, ...(file.file_name === undefined ? {} : { name: file.file_name }) })
    }
  }
  return result
}
