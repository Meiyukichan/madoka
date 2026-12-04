/**
 * 飞书卡片：问题选择与审批卡片（JSON 2.0）。
 *
 * 约定：卡片带 `config.update_multi`，交互靠 `card.action.trigger` 回调；
 * 回调里用返回新卡片的机制更新（不 PATCH）。
 *
 * @module dsh-magica-imp-lark/lark/cards
 */

export interface QuestionOption {
  readonly label: string
  readonly value: string
}

export interface QuestionCardInput {
  readonly interactionId: string
  readonly title: string
  readonly question: string
  readonly options: readonly QuestionOption[]
  /** 允许自定义输入（额外一项）。 */
  readonly allowCustom?: boolean
  /** 多选。 */
  readonly multiple?: boolean
}

export function questionCard(input: QuestionCardInput): Record<string, unknown> {
  const carry = { action: 'imp_pick', interaction_id: input.interactionId } as const
  const elements: Record<string, unknown>[] = [
    { tag: 'div', text: { tag: 'lark_md', content: `**${input.question}**` } },
  ]
  if (input.multiple === true) {
    const checkers = input.options.map((option, index) => ({
      tag: 'checker',
      name: `chk_${String(index)}`,
      text: { tag: 'plain_text', content: option.label },
    }))
    const formElements: Record<string, unknown>[] = [...checkers]
    if (input.allowCustom === true) {
      formElements.push({ tag: 'input', name: 'custom', placeholder: { tag: 'plain_text', content: '自定义输入（会并入所选）' } })
    }
    formElements.push({
      tag: 'button',
      name: 'submit',
      text: { tag: 'plain_text', content: '提交' },
      type: 'primary',
      form_action_type: 'submit',
      behaviors: [{ type: 'callback', value: { ...carry } }],
    })
    elements.push({ tag: 'form', name: 'pick_form', elements: formElements })
  } else {
    // 单选：按钮必须放进 `form` 里（与 `tools/send-card.mjs` 调通的那套结构一致）。
    // 裸 button + `width: 'fill'` + 顶层 `behaviors` 会被飞书客户端判成不可渲染，
    // 整张卡降级成「请升级至最新版本客户端」。
    elements.push({
      tag: 'form',
      name: 'pick_form',
      elements: input.options.map((option, index) => ({
        tag: 'button',
        name: 'pick_' + String(index),
        text: { tag: 'plain_text', content: option.label },
        type: 'default',
        form_action_type: 'submit',
        behaviors: [{ type: 'callback', value: { ...carry, choice: option.value } }],
      })),
    })
    if (input.allowCustom === true) {
      elements.push({ tag: 'hr' })
      elements.push({
        tag: 'form',
        name: 'custom_form',
        elements: [
          { tag: 'input', name: 'custom', placeholder: { tag: 'plain_text', content: '自定义输入' } },
          {
            tag: 'button',
            name: 'submit',
            text: { tag: 'plain_text', content: '提交自定义' },
            type: 'default',
            form_action_type: 'submit',
            behaviors: [{ type: 'callback', value: { ...carry, source: 'custom' } }],
          },
        ],
      })
    }
  }
  return {
    schema: '2.0',
    config: { update_multi: true, wide_screen_mode: true },
    header: { title: { tag: 'plain_text', content: input.title }, template: 'blue' },
    body: { elements },
  }
}

export type ApprovalDecision = 'once' | 'always' | 'reject'

export function approvalCard(input: { interactionId: string; toolName: string; reason?: string }): Record<string, unknown> {
  const lines = [`工具：\`${input.toolName}\``]
  if (input.reason !== undefined && input.reason !== '') lines.push(`原因：${input.reason}`)
  const button = (content: string, type: string, decision: ApprovalDecision): Record<string, unknown> => ({
    tag: 'button',
    text: { tag: 'plain_text', content },
    type,
    width: 'fill',
    behaviors: [{ type: 'callback', value: { action: 'imp_approve', interaction_id: input.interactionId, decision } }],
  })
  return {
    schema: '2.0',
    config: { update_multi: true, wide_screen_mode: true },
    header: { title: { tag: 'plain_text', content: '权限申请' }, template: 'orange' },
    body: {
      elements: [
        { tag: 'div', text: { tag: 'lark_md', content: lines.join('\n') } },
        button('允许一次', 'primary', 'once'),
        button('总是允许', 'default', 'always'),
        button('拒绝', 'danger', 'reject'),
      ],
    },
  }
}

/** 回调后展示的结果卡（无交互元素）。 */
export function answeredCard(input: { title: string; lines: readonly string[] }): Record<string, unknown> {
  return {
    schema: '2.0',
    config: { update_multi: true, wide_screen_mode: true },
    header: { title: { tag: 'plain_text', content: input.title }, template: 'green' },
    body: { elements: [{ tag: 'div', text: { tag: 'lark_md', content: input.lines.join('\n') } }] },
  }
}
