/**
 * Translation layer from card callbacks to imp interactions.
 *
 * Only pure parsing here; the service is responsible for actually calling the imp interaction bridge.
 *
 * @module dsh-magica-imp-lark/imp/interactions
 */
export type CardActionKind = 'pick' | 'approve' | 'unknown'

/** The part of an imp interaction event that lark needs (same shape as `ImpInteractionEvent`; does not import the imp implementation). */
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
  /** The "submit" action for multi-select. */
  readonly submit?: boolean
  /** Raw submitted multi-select form values (e.g. chk_0: true). */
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
    const submit = value.submit === true
    const custom = typeof form['custom'] === 'string' ? form['custom'] : undefined
    return {
      ...base,
      kind: 'pick',
      ...(choice === undefined ? {} : { choice }),
      ...(submit ? { submit: true } : {}),
      // Multi-select: pass `chk_<index>: true/false` through as-is; the service maps them back to option labels from the question.
      ...(Object.keys(form).length === 0 ? {} : { formValues: form }),
      ...(custom === undefined || custom.trim() === '' ? {} : { custom }),
      choices: strings(value.choices),
    }
  }

  return { ...base, kind: 'unknown', choices: [] }
}
