/**
 * Feishu cards: question selection (single/multi), approvals, and answer receipts.
 *
 * All use **card JSON 2.0** (`schema:'2.0'` + `config` + `header` + `body.elements`),
 * matching the skeletons verified in `docs/dm-assistant-report.md` §4.3 and `docs/group-assistant-report.md`.
 * Interaction callbacks use `card.action.trigger`; return `{ toast, card: { type: 'raw', data } }` for in-place updates.
 *
 * Two pitfalls (hit in real testing — do not revert):
 * - Single-select buttons go in `body.elements` and carry identity via `behaviors[].value`;
 * - Multi-select requires `form` + `checker` + a `submit` button (`form_action_type:'submit'`),
 *   and the submit callback gets the interaction id from `behaviors.value` and checked values from `form_value.chk_N`.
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
  /** Allow custom input (one extra item). */
  readonly allowCustom?: boolean
  /** Multi-select. */
  readonly multiple?: boolean
}

/** 2.0 card shell. */
function card2(header: { title: string; template: string }, elements: readonly Record<string, unknown>[]): Record<string, unknown> {
  return {
    schema: '2.0',
    config: { update_multi: true, wide_screen_mode: true },
    header: { title: { tag: 'plain_text', content: header.title }, template: header.template },
    body: { elements: [...elements] },
  }
}

/** 2.0 interactive button: identity lives in `behaviors[].value`. */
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
  // Title and body are often the same sentence (imp takes title from question): keep only the title when duplicated.
  const bodyText = input.question.trim() === input.title.trim() ? '' : input.question
  const elements: Record<string, unknown>[] = bodyText === ''
    ? []
    : [{ tag: 'div', text: { tag: 'lark_md', content: `**${bodyText}**` } }]

  if (input.multiple === true) {
    // Multi-select: form + checker + submit (checked state is managed client-side and submitted all at once as form_value).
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

export function answeredCard(input: { title: string; lines: readonly string[] }): Record<string, unknown> {
  return card2({ title: input.title, template: 'green' }, [
    { tag: 'div', text: { tag: 'lark_md', content: input.lines.join('\n') } },
  ])
}
