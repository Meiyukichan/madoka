/**
 * 飞书卡片：问题选择、审批、回答回执。
 *
 * **必须是卡片 1.0 结构**（`config` + `header` + 顶层 `elements`）。
 * 实测对照（同一 app、同一会话）：
 * - `schema:'2.0'` + `body.elements` → 存下来是 `{"title":…,"elements":[[{"tag":"img"}…"请升级至最新版本客户端"]]}`；
 * - 1.0 → 原样保存并正常渲染。
 * 交互靠 `card.action.trigger` 回调，回调里返回新卡片更新（不 PATCH）。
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
  /** 多选时已勾选的项：点击后重绘卡片，标出选中状态。 */
  readonly selected?: readonly string[]
}

/** 1.0 卡片外壳：`config` + `header` + 顶层 `elements`。 */
function card1(header: { title: string; template: string }, elements: readonly Record<string, unknown>[]): Record<string, unknown> {
  return {
    config: { wide_screen_mode: true, update_multi: true },
    header: { title: { tag: 'plain_text', content: header.title }, template: header.template },
    elements: [...elements],
  }
}

/** 1.0 的交互按钮：必须放在 `action.actions` 里，值走 `value`（回调里就是 `action.value`）。 */
function actionButton(
  label: string,
  value: Record<string, unknown>,
  type: 'default' | 'primary' | 'danger' = 'default',
): Record<string, unknown> {
  return { tag: 'button', text: { tag: 'plain_text', content: label }, type, value }
}

export function questionCard(input: QuestionCardInput): Record<string, unknown> {
  const carry = { action: 'imp_pick', interaction_id: input.interactionId } as const
  // 标题与正文常常是同一句话（imp 的 title 就取自 question）：重复时只留标题。
  const bodyText = input.question.trim() === input.title.trim() ? '' : input.question
  const elements: Record<string, unknown>[] = bodyText === ''
    ? []
    : [{ tag: 'div', text: { tag: 'lark_md', content: `**${bodyText}**` } }]

  if (input.multiple === true) {
    // 多选：form + checker + 提交。客户端实测（探针 E）这种组合能正常渲染勾选框。
    const checkers = input.options.map((option, index) => ({
      tag: 'checker',
      name: `chk_${String(index)}`,
      text: { tag: 'plain_text', content: option.label },
    }))
    elements.push({
      tag: 'form',
      name: 'pick_form',
      elements: [
        ...checkers,
        {
          tag: 'button',
          // 1.0 表单提交的回调只有 name + form_value（没有 value），
          // 所以把 interactionId 编进 name 里带回来。
          name: `imp_submit:${input.interactionId}`,
          text: { tag: 'plain_text', content: '提交' },
          type: 'primary',
          form_action_type: 'submit',
          value: { ...carry, submit: true },
        },
      ],
    })  } else {
    elements.push({
      tag: 'action',
      actions: input.options.map(option => actionButton(option.label, { ...carry, choice: option.value })),
    })
  }

  if (input.allowCustom === true) {
    elements.push({ tag: 'hr' })
    elements.push({
      tag: 'action',
      actions: [actionButton('自定义回答…', { ...carry, source: 'custom' })],
    })
  }

  return card1({ title: input.title, template: 'blue' }, elements)
}

export type ApprovalDecision = 'once' | 'always' | 'reject'

export function approvalCard(input: { interactionId: string; toolName: string; reason?: string }): Record<string, unknown> {
  const lines = [`工具：\`${input.toolName}\``]
  if (input.reason !== undefined && input.reason !== '') lines.push(`原因：${input.reason}`)
  return card1({ title: '权限申请', template: 'orange' }, [
    { tag: 'div', text: { tag: 'lark_md', content: lines.join('\n') } },
    {
      tag: 'action',
      actions: [
        actionButton('允许一次', { action: 'imp_approve', interaction_id: input.interactionId, decision: 'once' }, 'primary'),
        actionButton('总是允许', { action: 'imp_approve', interaction_id: input.interactionId, decision: 'always' }),
        actionButton('拒绝', { action: 'imp_approve', interaction_id: input.interactionId, decision: 'reject' }, 'danger'),
      ],
    },
  ])
}

export function answeredCard(input: { title: string; lines: readonly string[] }): Record<string, unknown> {
  return card1({ title: input.title, template: 'green' }, [
    { tag: 'div', text: { tag: 'lark_md', content: input.lines.join('\n') } },
  ])
}
