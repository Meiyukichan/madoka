/**
 * Dialog scaffolding and alerts: Sheet / Confirm / useAlert.
 *
 * @module dsh-magica-castboard/client/kit/dialog
 */
import { IconWarningOutlineRegular, Modal, Toast } from '@deepseek-ai/dsh-client-ui-primitives'
import { useCallback, useState, type ReactNode } from 'react'

import type { Translate } from '../labels/index.ts'
import { ActionButton } from './button.tsx'

/** Dialog width steps. */
export type SheetWidth = 'sm' | 'md' | 'lg' | 'wide'

/** Dialog props. */
export interface SheetProps {
  open: boolean
  onClose: () => void
  title: string
  hint?: string
  width?: SheetWidth
  className?: string
  bare?: boolean
  footer?: ReactNode
  children: ReactNode
}

/** Generic dialog shell. */
export function Sheet({ open, onClose, title, hint, width = 'md', className, bare = false, footer, children }: SheetProps) {
  return (
    <Modal
      open={open}
      onClose={onClose}
      title={title}
      {...(hint !== undefined && hint !== '' ? { description: hint } : {})}
      {...(bare ? { headless: true as const } : { closeLabel: '关闭' })}
      className={`lt-sheet lt-sheet-${width}${className === undefined ? '' : ` ${className}`}`}
      contentClassName="lt-sheet-content"
      {...(footer === undefined ? {} : { footer })}
    >
      {children}
    </Modal>
  )
}

/** Confirm-dialog props. */
export interface ConfirmProps {
  title: string
  body: string
  confirmLabel: string
  cancelLabel: string
  onConfirm: () => void
  onCancel: () => void
  danger?: boolean
}

/** Second-step confirmation (cancel on the left, focused by default). */
export function Confirm({ title, body, confirmLabel, cancelLabel, onConfirm, onCancel, danger = true }: ConfirmProps) {
  return (
    <Sheet
      open
      onClose={onCancel}
      title={title}
      hint={body}
      width="sm"
      className="lt-sheet-confirm"
      footer={(
        <>
          <ActionButton tone="outline" autoFocus onClick={onCancel}>{cancelLabel}</ActionButton>
          <ActionButton tone={danger ? 'danger' : 'primary'} onClick={onConfirm}>{confirmLabel}</ActionButton>
        </>
      )}
    >
      {null}
    </Sheet>
  )
}

/** Non-blocking alert: uses DSH's top Toast rather than a Modal shell. */
export function useAlert(_t: Translate): { alert: (message: string) => void; node: ReactNode } {
  const [message, setMessage] = useState<{ id: number; text: string } | null>(null)
  const node = message === null
    ? null
    : (
        <Toast
          key={message.id}
          text={message.text}
          icon={<IconWarningOutlineRegular size={16} />}
          holdMs={4500}
          onDone={() => { setMessage(null) }}
        />
      )
  const alert = useCallback((text: string) => {
    setMessage(current => ({ id: (current?.id ?? 0) + 1, text }))
  }, [])
  return { alert, node }
}
