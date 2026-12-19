/**
 * lark's imp template: one template per platform, with the label fixed to `lark`.
 *
 * **No prefilled persona**: the template only declares platform capabilities (where this assistant receives messages, how attachments come in). Persona belongs to each
 * assistant itself and is filled in by the user when creating it; prefilling a generic persona here would force the user to delete it before writing their own.
 *
 * @module dsh-magica-imp-lark/imp/template
 */
export interface LarkTemplateDraft {
  readonly templateId: string
  readonly label: string
  readonly name: { readonly zh: string; readonly en: string }
  readonly description: string
  readonly plugin: string
}

export function larkTemplateDraft(): LarkTemplateDraft {
  return {
    templateId: 'lark-assistant',
    label: 'lark',
    name: { zh: '飞书助手', en: 'Lark Assistant' },
    description: '飞书单聊/群聊助手：接收消息、附件与卡片，交给 imp 的会话与蒸馏。',
    plugin: '@meiyukichan/dsh-magica-imp-lark',
  }
}
