/**
 * Text settings row: the input uses the official Input primitive; `TextFieldRow` is controlled by the store,
 * and `LogoFieldRow` additionally shows an empty setting as `default`; clearing it or entering `default` both save as empty (unconfigured).
 * @module dsh-magica-pwa/client/TextField
 */
import { useEffect, useRef, useState } from 'react'
import { Input } from '@deepseek-ai/dsh-client-ui-primitives'

import { cls } from './styles.ts'

export interface TextFieldRowProps {
  title: string
  value: string
  placeholder?: string
  onChange: (value: string) => void
}

/** Regular text row (launchCommand): empty values show the placeholder and save as an empty string. */
export function TextFieldRow({ title, value, placeholder, onChange }: TextFieldRowProps) {
  return (
    <div className={cls.row}>
      <div className={cls.rowText}>
        <div className={cls.title}>{title}</div>
      </div>
      <div className={cls.control}>
        <Input
          className={cls.textInput}
          aria-label={title}
          value={value}
          placeholder={placeholder}
          onChange={(event) => { onChange(event.target.value) }}
          onKeyDown={(event) => {
            if (event.key === 'Enter') {
              event.preventDefault()
              event.currentTarget.blur()
            }
          }}
        />
      </div>
    </div>
  )
}

export interface LogoFieldRowProps {
  title: string
  value: string
  /** Default value shown when unconfigured (`default`). */
  defaultLabel: string
  onChange: (value: string) => void
}

/** Logo path row: empty settings show default; focusing for editing does not force a refill. */
export function LogoFieldRow({ title, value, defaultLabel, onChange }: LogoFieldRowProps) {
  const [text, setText] = useState(value === '' ? defaultLabel : value)
  const focused = useRef(false)

  useEffect(() => {
    if (focused.current) return
    setText(value === '' ? defaultLabel : value)
  }, [value, defaultLabel])

  const isDefault = (raw: string): boolean => {
    const trimmed = raw.trim()
    return trimmed === '' || trimmed.toLowerCase() === defaultLabel.toLowerCase()
  }

  const normalized = (raw: string): string => (isDefault(raw) ? '' : raw)
  const defaultKey = defaultLabel.toLowerCase()

  return (
    <div className={cls.row}>
      <div className={cls.rowText}>
        <div className={cls.title}>{title}</div>
      </div>
      <div className={cls.control}>
        <Input
          className={cls.textInput}
          aria-label={title}
          value={text}
          placeholder={defaultLabel}
          onFocus={() => { focused.current = true }}
          onChange={(event) => {
            setText(event.target.value)
            onChange(normalized(event.target.value))
          }}
          onBlur={() => {
            focused.current = false
            const trimmed = text.trim()
            if (trimmed === '' || trimmed.toLowerCase() === defaultKey) {
              setText(defaultLabel)
              onChange('')
            } else {
              setText(trimmed)
              onChange(trimmed)
            }
          }}
          onKeyDown={(event) => {
            if (event.key === 'Enter') {
              event.preventDefault()
              event.currentTarget.blur()
            }
          }}
        />
      </div>
    </div>
  )
}
