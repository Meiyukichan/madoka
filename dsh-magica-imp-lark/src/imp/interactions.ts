/**
 * 卡片回调 → imp 交互的翻译层。
 *
 * 只做纯函数解析；真正调用 imp 交互桥由 service 负责。
 *
 * @module dsh-magica-imp-lark/imp/interactions
 */
export type CardActionKind = 'pick' | 'approve' | 'unknown'

/** imp 交互事件里 lark 需要的那部分（与 `ImpInteractionEvent` 同形，不 import imp 实现）。 */
export interface LarkInteractionEvent {
  readonly event: 'requested' | 'closed'
  readonly trackId?: string
  readonly interaction: {
    readonly id: string
    readonly kind: 'approval' | 'question'
    readonly title: string
    readonly body: string
    readonly options?: readonly { readonly label: string; readonly description?: string }[]
    readonly multiSelect?: boolean
    readonly createdAt: number
  }
  readonly outcome?: 'answered' | 'rejected' | 'cancelled' | 'expired'
}

export interface ParsedCardAction {
  readonly kind: CardActionKind
  readonly interactionId?: string
  readonly messageId?: string
  readonly operatorId?: string
  readonly choice?: string
  /** 多选的「切换某一项」：值就是选项 label。 */
  readonly toggle?: string
  /** 多选的「提交」。 */
  readonly submit?: boolean
  /** 多选表单的原始提交值（chk_0: true 之类）。 */
  readonly formValues?: Readonly<Record<string, unknown>>
  readonly custom?: string
  readonly choices: readonly string[]
  readonly decision?: 'once' | 'always' | 'reject'
}

interface RawCardAction {
  readonly operator?: { readonly open_id?: string; readonly operator_id?: { readonly open_id?: string } }
  readonly context?: { readonly open_message_id?: string; readonly open_chat_id?: string }
  readonly open_message_id?: string
  readonly action?: {
    /** 1.0 表单提交时只有 
ame（比如 submit），没有 alue。 */
    readonly name?: string
    readonly value?: Record<string, unknown>
    readonly form_value?: Record<string, unknown>
    readonly option?: unknown
  }
}

function strings(value: unknown): string[] {
  if (Array.isArray(value)) return value.map(String).filter(item => item !== '')
  if (typeof value === 'string') return value.split(',').map(item => item.trim()).filter(item => item !== '')
  return []
}

export function parseCardAction(raw: unknown): ParsedCardAction {
  const data = (raw ?? {}) as RawCardAction
  const action = data.action ?? {}
  const value = action.value ?? {}
  const form = action.form_value ?? {}
  const messageId = data.context?.open_message_id ?? data.open_message_id
  const operatorId = data.operator?.open_id ?? data.operator?.operator_id?.open_id
  const interactionId = typeof value.interaction_id === 'string' ? value.interaction_id : undefined
  const base = {
    ...(interactionId === undefined ? {} : { interactionId }),
    ...(messageId === undefined ? {} : { messageId }),
    ...(operatorId === undefined ? {} : { operatorId }),
  }

  if (value.action === 'imp_approve') {
    const decision = value.decision
    return {
      ...base,
      kind: 'approve',
      decision: decision === 'once' || decision === 'always' || decision === 'reject' ? decision : 'reject',
      choices: [],
    }
  }

  if (value.action === 'imp_pick') {
    const choice = typeof value.choice === 'string' ? value.choice : undefined
  const toggle = typeof value.toggle === 'string' ? value.toggle : undefined
  const submit = value.submit === true
    const choices = strings(form['chk_0'] !== undefined ? undefined : form['choices'])
    const explicit = strings(value.choices)
    const custom = typeof form['custom'] === 'string' ? form['custom'] : undefined
    return {
      ...base,
      kind: 'pick',
      ...(choice === undefined ? {} : { choice }),
      ...(toggle === undefined ? {} : { toggle }),
      ...(submit ? { submit: true } : {}),
      ...(Object.keys(form).length === 0 ? {} : { formValues: form }),
      ...(custom === undefined || custom.trim() === '' ? {} : { custom }),
      choices: [...new Set([...explicit, ...choices])],
    }
  }

  // 1.0 表单提交：没有 value，只有 name + form_value；interactionId 编在 name 里。
  if (action.name !== undefined && action.name.startsWith('imp_submit:') && Object.keys(form).length > 0) {
    const submitId = action.name.slice('imp_submit:'.length)
    return {
      ...(submitId === '' ? base : { ...base, interactionId: submitId }),
      kind: 'pick',
      submit: true,
      formValues: form,
      choices: [],
    }
  }

  return { ...base, kind: 'unknown', choices: [] }
}
