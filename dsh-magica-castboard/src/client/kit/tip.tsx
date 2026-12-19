/**
 * Unified tooltip for the panel: uses DSH primitives' Tooltip directly, so delay,
 * positioning, material, and keyboard-focus behavior match the shell exactly.
 *
 * @module dsh-magica-castboard/client/kit/tip
 */
import { Tooltip, type TooltipSide } from '@deepseek-ai/dsh-client-ui-primitives'
import type { ReactElement } from 'react'

type TooltipAnchor = Parameters<typeof Tooltip>[0]['children']

/** Wraps a DSH Tooltip; defaults to the anchor's right side like the shell; `portal` keeps the tooltip from being clipped by the board lanes' overflow. */
export function Tip({ label, children, side = 'right', align = 'center' }: {
  label: string
  children: ReactElement
  side?: TooltipSide
  align?: 'center' | 'end'
}) {
  return (
    <Tooltip label={label} side={side} align={align} portal>
      {children as TooltipAnchor}
    </Tooltip>
  )
}
