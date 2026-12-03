/**
 * lark 的 imp 模板：一个平台一个模板，label 固定 `lark`。
 *
 * @module dsh-magica-imp-lark/imp/template
 */
export interface LarkTemplateDraft {
  readonly templateId: string
  readonly label: string
  readonly name: { readonly zh: string; readonly en: string }
  readonly description: string
  readonly plugin: string
  readonly persona: string
}

export function larkTemplateDraft(): LarkTemplateDraft {
  return {
    templateId: 'lark-assistant',
    label: 'lark',
    name: { zh: '飞书助手', en: 'Lark Assistant' },
    description: '飞书单聊/群聊助手：接收消息、附件与卡片，交给 imp 的会话与蒸馏。',
    plugin: '@meiyukichan/dsh-magica-imp-lark',
    persona: [
      'You are the Lark assistant for one team. You answer in Chinese unless asked otherwise.',
      'Keep replies short: conclusion first, then at most two sentences of reasoning.',
      'When a request needs files or commands, dispatch a child issue instead of doing it in the chat session.',
      'Never answer private questions for anyone except the owner.',
    ].join('\n'),
  }
}
