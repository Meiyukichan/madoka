/**
 * lark 的 imp 模板：一个平台一个模板，label 固定 `lark`。
 *
 * **不带预填人格**：模板只声明平台能力（这个助手从哪收消息、附件怎么进来）。人格属于每个
 * 助手自己，由用户在建助手时填写；这里预填一段通用人格，用户还得先删掉它才能写自己的。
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
