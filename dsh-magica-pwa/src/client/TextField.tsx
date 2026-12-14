/**
 * 文本设置行：输入框用官方 Input 原语；`TextFieldRow` 受控于 store，
 * `LogoFieldRow` 额外把空配置显示为 `default`，清空 / 输入 `default` 都保存为空（不配置）。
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
  onFlush: () => void
}

/** 普通文本行（launchCommand）：空值显示 placeholder，保存空字符串。 */
export function TextFieldRow({ title, value, placeholder, onChange, onFlush }: TextFieldRowProps) {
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
          onBlur={onFlush}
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
  /** 未配置时显示的默认值（`default`）。 */
  defaultLabel: string
  onChange: (value: string) => void
  onFlush: () => void
}

/** Logo 路径行：空配置显示 default，聚焦编辑时不强制回填。 */
export function LogoFieldRow({ title, value, defaultLabel, onChange, onFlush }: LogoFieldRowProps) {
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
            onFlush()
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
