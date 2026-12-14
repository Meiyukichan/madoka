/**
 * 可键盘编辑、可滚轮步进的数字行。
 *
 * 滚轮用原生 `wheel` 监听并显式 `{ passive: false }`（React 的 onWheel 在根节点上是 passive，
 * preventDefault 会被忽略）；只有输入框聚焦时才接管滚轮，避免抢页面滚动。
 * 视觉照抄官方 `ui-theme/FontSizeRow` 的 stepper pill（hover/focus 显示上下箭头）。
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
  /** 单位（如 px）；不传则不显示。 */
  unit?: string
  t: Translate
  onCommit: (value: number) => void
  onFlush: () => void
}

export function NumberField({ title, value, min, max, unit, t, onCommit, onFlush }: NumberFieldProps) {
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
      // 连续滚轮事件可能早于下一次 render：先更新 ref（乐观值），避免同一帧内丢步。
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
            onBlur={() => { commit(draft); onFlush() }}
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
