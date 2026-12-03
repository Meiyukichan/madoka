/**
 * 卡片回调 → imp 交互的翻译层。
 *
 * 只做纯函数解析；真正调用 imp 交互桥由 service 负责。
 *
 * @module dsh-magica-imp-lark/imp/interactions
 */
export type CardActionKind = 'pick' | 'approve' | 'unknown'

export interface ParsedCardAction {
  readonly kind: CardActionKind
  readonly messageId?: string
  readonly operatorId?: string
  readonly choice?: string
  readonly custom?: string
  readonly choices: readonly string[]
  readonly decision?: 'once' | 'always' | 'reject'
}

interface RawCardAction {
  readonly operator?: { readonly open_id?: string; readonly operator_id?: { readonly open_id?: string } }
  readonly context?: { readonly open_message_id?: string; readonly open_chat_id?: string }
  readonly open_message_id?: string
  readonly action?: {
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
  const base = {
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
    const choices = strings(form['chk_0'] !== undefined ? undefined : form['choices'])
    const explicit = strings(value.choices)
    const custom = typeof form['custom'] === 'string' ? form['custom'] : undefined
    return {
      ...base,
      kind: 'pick',
      ...(choice === undefined ? {} : { choice }),
      ...(custom === undefined || custom.trim() === '' ? {} : { custom }),
      choices: [...new Set([...explicit, ...choices])],
    }
  }

  return { ...base, kind: 'unknown', choices: [] }
}
