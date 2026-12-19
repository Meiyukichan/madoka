/**
 * Outbound: send text/images/files, split long text, @ mentions.
 *
 * @module dsh-magica-imp-lark/lark/outbound
 */
import { readFileSync } from 'node:fs'
import { basename } from 'node:path'

import type { LarkClient } from './client.ts'

export interface SendTarget {
  readonly chatId: string
  /** Reply to a specific message (optional). */
  readonly replyTo?: string
  /** open_id list to @ mention (optional). */
  readonly at?: readonly string[]
}

export const MAX_TEXT_CHARS = 4_000

/** Split overly long text at paragraphs/newlines, avoiding cutting sentences where possible. */
export function splitText(text: string, maxChars = MAX_TEXT_CHARS): readonly string[] {
  if (text.length <= maxChars) return [text]
  const chunks: string[] = []
  let rest = text
  while (rest.length > maxChars) {
    const window = rest.slice(0, maxChars)
    const cut = Math.max(window.lastIndexOf('\n'), window.lastIndexOf('。'), window.lastIndexOf('. '))
    const at = cut > maxChars / 2 ? cut + 1 : maxChars
    chunks.push(rest.slice(0, at))
    rest = rest.slice(at)
  }
  if (rest !== '') chunks.push(rest)
  return chunks
}

function atPrefix(at: readonly string[] | undefined): string {
  if (at === undefined || at.length === 0) return ''
  return `${at.map(id => (id === 'all' ? '<at user_id="all"></at>' : `<at user_id="${id}"></at>`)).join(' ')} `
}

/**
 * The `at` parameter of `imp_response` only becomes a real Feishu @ prefix in **group chats**; it is ignored in direct chats.
 * Feishu text messages use `<at user_id="ou_xxx"></at>` (`all` means @everyone).
 */
export function targetForReply(input: {
  readonly chatId: string
  readonly chatType: 'p2p' | 'group'
  readonly at?: string
}): SendTarget {
  const at = input.at?.trim() ?? ''
  if (input.chatType !== 'group' || at === '') return { chatId: input.chatId }
  return { chatId: input.chatId, at: [at] }
}

export class LarkOutbound {
  private readonly client: LarkClient
  private readonly fetchImpl: typeof fetch
  private readonly baseUrl: string

  constructor(options: { client: LarkClient; baseUrl: string; fetchImpl?: typeof fetch }) {
    this.client = options.client
    this.baseUrl = options.baseUrl
    this.fetchImpl = options.fetchImpl ?? fetch
  }

  async sendText(target: SendTarget, text: string): Promise<readonly string[]> {
    const ids: string[] = []
    const prefix = atPrefix(target.at)
    for (const [index, chunk] of splitText(text).entries()) {
      // @ only goes on the first chunk: when a long reply is split into several messages, repeating it only spams/notifies again.
      const content = JSON.stringify({ text: `${index === 0 ? prefix : ''}${chunk}` })
      const id = target.replyTo === undefined
        ? await this.create(target.chatId, 'text', content)
        : await this.reply(target.replyTo, 'text', content)
      ids.push(id)
    }
    return ids
  }

  async sendImage(target: SendTarget, filePath: string): Promise<string> {
    const key = await this.uploadImage(filePath)
    const content = JSON.stringify({ image_key: key })
    return target.replyTo === undefined
      ? await this.create(target.chatId, 'image', content)
      : await this.reply(target.replyTo, 'image', content)
  }

  async sendFile(target: SendTarget, filePath: string): Promise<string> {
    const key = await this.uploadFile(filePath)
    const content = JSON.stringify({ file_key: key })
    return target.replyTo === undefined
      ? await this.create(target.chatId, 'file', content)
      : await this.reply(target.replyTo, 'file', content)
  }

  /** Send an interactive card (question / approval); the result comes back via the card.action.trigger callback. */
  async sendCard(target: SendTarget, card: Record<string, unknown>): Promise<string> {
    const content = JSON.stringify(card)
    return target.replyTo === undefined
      ? await this.create(target.chatId, 'interactive', content)
      : await this.reply(target.replyTo, 'interactive', content)
  }

  private async create(chatId: string, msgType: string, content: string): Promise<string> {
    const data = await this.client.call<{ message_id: string }>(
      'POST', '/open-apis/im/v1/messages?receive_id_type=chat_id',
      { receive_id: chatId, msg_type: msgType, content },
    )
    return data?.message_id ?? ''
  }

  private async reply(messageId: string, msgType: string, content: string): Promise<string> {
    const data = await this.client.call<{ message_id: string }>(
      'POST', `/open-apis/im/v1/messages/${messageId}/reply`, { msg_type: msgType, content },
    )
    return data?.message_id ?? ''
  }

  async uploadImage(filePath: string): Promise<string> {
    const bytes = readFileSync(filePath)
    const type = /\.png$/i.test(filePath) ? 'image/png' : /\.gif$/i.test(filePath) ? 'image/gif' : 'image/jpeg'
    const form = new FormData()
    form.append('image_type', 'message')
    form.append('image', new Blob([bytes], { type }), basename(filePath))
    const body = await this.upload('/open-apis/im/v1/images', form)
    return String(body.data?.image_key ?? '')
  }

  async uploadFile(filePath: string): Promise<string> {
    const bytes = readFileSync(filePath)
    const ext = basename(filePath).split('.').pop()?.toLowerCase() ?? ''
    const fileType = ext === 'pdf' ? 'pdf'
      : ext === 'doc' || ext === 'docx' ? 'doc'
        : ext === 'xls' || ext === 'xlsx' ? 'xls'
          : ext === 'ppt' || ext === 'pptx' ? 'ppt'
            : ext === 'mp4' ? 'mp4'
              : ext === 'opus' || ext === 'ogg' ? 'opus'
                : 'stream'
    const form = new FormData()
    form.append('file_type', fileType)
    form.append('file_name', basename(filePath))
    form.append('file', new Blob([bytes], { type: 'application/octet-stream' }), basename(filePath))
    const body = await this.upload('/open-apis/im/v1/files', form)
    return String(body.data?.file_key ?? '')
  }

  private async upload(path: string, form: FormData): Promise<{ code: number; msg: string; data?: { image_key?: string; file_key?: string } }> {
    const token = await this.client.tenantToken()
    const response = await this.fetchImpl(`${this.baseUrl}${path}`, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}` },
      body: form,
      signal: AbortSignal.timeout(120_000),
    })
    return await response.json() as { code: number; msg: string; data?: { image_key?: string; file_key?: string } }
  }
}
