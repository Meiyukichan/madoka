/**
 * 飞书卡片：问题选择（单选/多选）、审批、回答回执。
 *
 * 统一用**卡片 JSON 2.0**（`schema:'2.0'` + `config` + `header` + `body.elements`），
 * 与 `docs/dm-assistant-report.md` §4.3、`docs/group-assistant-report.md` 里验证通过的骨架一致。
 * 交互回调走 `card.action.trigger`；返回 `{ toast, card: { type: 'raw', data } }` 原地更新。
 *
 * 两条易错点（真机踩过，勿改回去）：
 * - 单选按钮放 `body.elements` 里、用 `behaviors[].value` 带身份；
 * - 多选必须 `form` + `checker` + `submit` 按钮（`form_action_type:'submit'`），
 *   提交回调靠 `behaviors.value` 拿 interaction id、靠 `form_value.chk_N` 拿勾选值。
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

/** 2.0 卡片外壳。 */
function card2(header: { title: string; template: string }, elements: readonly Record<string, unknown>[]): Record<string, unknown> {
  return {
    schema: '2.0',
    config: { update_multi: true, wide_screen_mode: true },
    header: { title: { tag: 'plain_text', content: header.title }, template: header.template },
    body: { elements: [...elements] },
  }
}

/** 2.0 交互按钮：身份放在 `behaviors[].value`。 */
function actionButton(
  label: string,
  value: Record<string, unknown>,
  type: 'default' | 'primary' | 'danger' = 'default',
): Record<string, unknown> {
  return {
    tag: 'button',
    text: { tag: 'plain_text', content: label },
    type,
    width: 'fill',
    behaviors: [{ type: 'callback', value }],
  }
}

export function questionCard(input: QuestionCardInput): Record<string, unknown> {
  const carry = { action: 'imp_pick', interaction_id: input.interactionId } as const
  // 标题与正文常常是同一句话（imp 的 title 就取自 question）：重复时只留标题。
  const bodyText = input.question.trim() === input.title.trim() ? '' : input.question
  const elements: Record<string, unknown>[] = bodyText === ''
    ? []
    : [{ tag: 'div', text: { tag: 'lark_md', content: `**${bodyText}**` } }]

  if (input.multiple === true) {
    // 多选：form + checker + 提交（勾选态由客户端管理，提交时一次性回传 form_value）。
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
      behaviors: [{ type: 'callback', value: { ...carry, submit: true } }],
    })
    elements.push({ tag: 'form', name: 'checks_form', elements: formElements })
  } else {
    for (const option of input.options) {
      elements.push(actionButton(option.label, { ...carry, choice: option.value }))
    }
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

  return card2({ title: input.title, template: 'blue' }, elements)
}

export type ApprovalDecision = 'once' | 'always' | 'reject'

export function approvalCard(input: { interactionId: string; toolName: string; reason?: string }): Record<string, unknown> {
  const lines = [`工具：\`${input.toolName}\``]
  if (input.reason !== undefined && input.reason !== '') lines.push(`原因：${input.reason}`)
  return card2({ title: '权限申请', template: 'orange' }, [
    { tag: 'div', text: { tag: 'lark_md', content: lines.join('\n') } },
    actionButton('允许一次', { action: 'imp_approve', interaction_id: input.interactionId, decision: 'once' }, 'primary'),
    actionButton('总是允许', { action: 'imp_approve', interaction_id: input.interactionId, decision: 'always' }),
    actionButton('拒绝', { action: 'imp_approve', interaction_id: input.interactionId, decision: 'reject' }, 'danger'),
  ])
}

export function answeredCard(input: { title: string; lines: readonly string[] }): Record<string, unknown> {
  return card2({ title: input.title, template: 'green' }, [
    { tag: 'div', text: { tag: 'lark_md', content: input.lines.join('\n') } },
  ])
}
