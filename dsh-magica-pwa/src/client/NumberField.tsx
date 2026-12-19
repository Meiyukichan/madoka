/**
 * Numeric row that supports keyboard editing and wheel stepping.
 *
 * The wheel uses a native `wheel` listener with explicit `{ passive: false }` (React's onWheel is passive at the root,
 * so preventDefault would be ignored); only take over the wheel while the input is focused, to avoid stealing page scrolling.
 * The visuals mirror the official `ui-theme/FontSizeRow` stepper pill (up/down arrows shown on hover/focus).
 * @module dsh-magica-pwa/client/NumberField
 */
import { useEffect, useRef, useState } from 'react'
import type { PropsLocale } from '@deepseek-ai/dsh-client-ui-slots'
import {
  IconChevronDownOutlineRegular,
  IconChevronUpOutlineRegular,
  Input,
} from '@deepseek-ai/dsh-client-ui-primitives'

import { clampNumber } from '../shared.ts'
import { cls } from './styles.ts'

type Translate = PropsLocale<'dsh-magica-pwa'>['t']

export interface NumberFieldProps {
  title: string
  value: number
  min: number
  max: number
  /** Unit (e.g. px); not shown when omitted. */
  unit?: string
  t: Translate
  onCommit: (value: number) => void
}

export function NumberField({ title, value, min, max, unit, t, onCommit }: NumberFieldProps) {
  const [draft, setDraft] = useState(String(value))
  const inputRef = useRef<HTMLInputElement>(null)
  const latest = useRef({ value, min, max, onCommit })
  latest.current = { value, min, max, onCommit }

  useEffect(() => {
    setDraft(String(value))
  }, [value])

  useEffect(() => {
    const input = inputRef.current
    if (input === null) return undefined
    const onWheel = (event: WheelEvent): void => {
      if (document.activeElement !== input || event.deltaY === 0) return
      event.preventDefault()
      const current = latest.current
      const next = clampNumber(current.value + (event.deltaY < 0 ? 1 : -1), current.min, current.max)
      if (next === current.value) return
      // Rapid wheel events may arrive before the next render: update the ref first (optimistic value) so steps are not lost within a frame.
      current.value = next
      setDraft(String(next))
      current.onCommit(next)
    }
    input.addEventListener('wheel', onWheel, { passive: false })
    return () => { input.removeEventListener('wheel', onWheel) }
  }, [])

  const commit = (raw: string): void => {
    const trimmed = raw.trim()
    const parsed = Number(trimmed)
    if (trimmed === '' || !Number.isFinite(parsed)) {
      setDraft(String(value))
      return
    }
    const next = clampNumber(Math.round(parsed), min, max)
    setDraft(String(next))
    if (next !== value) onCommit(next)
  }

  const step = (delta: number): void => {
    const current = latest.current
    const next = clampNumber(current.value + delta, current.min, current.max)
    if (next === current.value) return
    current.value = next
    setDraft(String(next))
    current.onCommit(next)
  }

  return (
    <div className={cls.row}>
      <div className={cls.rowText}>
        <div className={cls.title}>{title}</div>
      </div>
      <div className={cls.control}>
        <span className={cls.stepper}>
          <Input
            ref={inputRef}
            className={cls.number}
            type="text"
            inputMode="numeric"
            aria-label={title}
            value={draft}
            onChange={(event) => { setDraft(event.target.value) }}
            onBlur={() => { commit(draft) }}
            onKeyDown={(event) => {
              if (event.key === 'Enter') {
                event.preventDefault()
                event.currentTarget.blur()
                return
              }
              if (event.key === 'Escape') {
                event.preventDefault()
                setDraft(String(value))
                return
              }
              if (event.key === 'ArrowUp') {
                event.preventDefault()
                step(1)
                return
              }
              if (event.key === 'ArrowDown') {
                event.preventDefault()
                step(-1)
              }
            }}
          />
          <span className={cls.arrows}>
            <button
              type="button"
              className={cls.arrow}
              aria-label={`${t('number.increase')} ${title}`}
              disabled={value >= max}
              onMouseDown={(event) => { event.preventDefault() }}
              onClick={() => { step(1) }}
            >
              <IconChevronUpOutlineRegular size={9} />
            </button>
            <button
              type="button"
              className={cls.arrow}
              aria-label={`${t('number.decrease')} ${title}`}
              disabled={value <= min}
              onMouseDown={(event) => { event.preventDefault() }}
              onClick={() => { step(-1) }}
            >
              <IconChevronDownOutlineRegular size={9} />
            </button>
          </span>
        </span>
        {unit !== undefined && unit !== '' && <span className={cls.unit}>{unit}</span>}
      </div>
    </div>
  )
}
