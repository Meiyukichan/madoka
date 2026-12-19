/**
 * Buttons and inline chips: ActionButton / CloseButton / GlyphLabel.
 *
 * @module dsh-magica-castboard/client/kit/button
 */
import { Button, IconCloseOutlineRegular, type ButtonVariant } from '@deepseek-ai/dsh-client-ui-primitives'
import type { ButtonHTMLAttributes, ReactNode } from 'react'
import { Tip } from './tip.tsx'

/** Button variants. */
export type ActionTone = 'primary' | 'outline' | 'ghost' | 'danger'

/** Action-button props. */
export interface ActionButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  tone?: ActionTone
  size?: 'sm' | 'md'
  icon?: ReactNode
  /** DSH Tooltip text; do not use the native `title` attribute. */
  tooltip?: string
}

/** Thin wrapper around the official Button: adds the danger variant and stable hook classes. */
export function ActionButton({ tone = 'ghost', size, icon, tooltip, className, children, type = 'button', ...rest }: ActionButtonProps) {
  const variant: ButtonVariant = tone === 'primary' ? 'primary' : tone === 'ghost' ? 'ghost' : 'outline'
  const classes = ['lt-btn', tone === 'danger' ? 'lt-btn-danger' : '', className ?? ''].filter(part => part !== '').join(' ')
  const button = (
    <Button
      variant={variant}
      type={type}
      {...(size === undefined ? {} : { size })}
      {...(icon === undefined ? {} : { icon })}
      className={classes}
      data-tone={tone}
      {...rest}
    >
      {children}
    </Button>
  )
  return tooltip === undefined ? button : <Tip label={tooltip}>{button}</Tip>
}

/** Close button. */
export function CloseButton({ label, onClick }: { label: string; onClick: () => void }) {
  return (
    <button type="button" className="lt-close" aria-label={label} onClick={onClick}>
      <IconCloseOutlineRegular size={14} />
    </button>
  )
}

/** Inline chip with icon + text. */
export function GlyphLabel({ icon, children, className }: { icon: ReactNode; children?: ReactNode; className?: string }) {
  return (
    <span className={className === undefined ? 'lt-glyph' : `lt-glyph ${className}`}>
      {icon}
      {children}
    </span>
  )
}
