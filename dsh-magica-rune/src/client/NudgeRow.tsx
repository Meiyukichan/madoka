/**
 * The "reminder threshold" row in general settings.
 *
 * Visuals copied item by item from `ui-theme`'s FontSizeRow: the same row spacing (16px vertical +
 * 0.5px divider), the same stepper pill (min-width 72 / height 36 / radius md / bg-module-platform),
 * centered tabular-nums digits, right-side arrows revealed on hover, and the unit after the pill.
 */
import {
  IconChevronDownOutlineRegular, IconChevronUpOutlineRegular,
} from '@deepseek-ai/dsh-client-ui-primitives'

/** Injection surface needed by this row (the slot turns each `hooks` key into a `use<Key>` hook). */
export interface NudgeRowProps {
  /** The slot turns `hooks: { everyToolCalls }` into this hook; the snapshot is the **whole state object**. */
  useEveryToolCalls: <R>(selector: (value: { everyToolCalls: number }) => R) => R
  /** Optimistic update + debounce: echoes immediately, persistence is merged in the background. */
  setEveryToolCalls: (value: number) => void
  t: (key: string) => string
}

const MIN = 1
const MAX = 100

/**
 * General-settings row: after how many consecutive tool calls with no text output to remind.
 * @param props - Current value, setter, and text.
 * @returns One settings row.
 */
export function NudgeRow({ useEveryToolCalls, setEveryToolCalls, t }: NudgeRowProps) {
  const value = useEveryToolCalls(state => state.everyToolCalls)

  const commit = (next: number): void => {
    const clamped = Math.min(MAX, Math.max(MIN, Math.round(next)))
    if (clamped === value) return
    setEveryToolCalls(clamped)
  }

  return (
    <div className="rune-setting-row">
      <div className="rune-setting-text">
        <div className="rune-setting-title">{t('nudge.title')}</div>
        <div className="rune-setting-desc">{t('nudge.description')}</div>
      </div>
      <div className="rune-setting-control">
        <div className="rune-stepper">
          <span className="rune-stepper-value">{value}</span>
          <span className="rune-stepper-arrows">
            <button
              type="button"
              className="rune-stepper-arrow"
              aria-label={t('nudge.increase')}
              disabled={value >= MAX}
              onClick={() => { commit(value + 1) }}
            >
              <IconChevronUpOutlineRegular size={9} />
            </button>
            <button
              type="button"
              className="rune-stepper-arrow"
              aria-label={t('nudge.decrease')}
              disabled={value <= MIN}
              onClick={() => { commit(value - 1) }}
            >
              <IconChevronDownOutlineRegular size={9} />
            </button>
          </span>
        </div>
        <span className="rune-stepper-unit">{t('nudge.unit')}</span>
      </div>
    </div>
  )
}
