/**
 * 「设置 → Pwa 桌面」整页设置。
 *
 * 组件不接触 ctx：`t` 来自 slot 的 `locale: NS`；状态和写入来自 slot `inject` 的
 * `hooks.settings`（useSettings）与 `load / update / flush`。
 * @module dsh-magica-pwa/client/PwaDesktopSection
 */
import { useEffect, useRef } from 'react'
import type { PropsLocale } from '@deepseek-ai/dsh-client-ui-slots'

import {
  PWA_MAX_BAR_HEIGHT,
  PWA_MAX_PORT,
  PWA_MIN_BAR_HEIGHT,
  PWA_MIN_PORT,
  type PwaSettings,
} from '../shared.ts'
import type { PwaDesktopState } from './controller.ts'
import { NumberField } from './NumberField.tsx'
import { LogoFieldRow, TextFieldRow } from './TextField.tsx'
import { cls } from './styles.ts'

export interface PwaDesktopSectionProps extends PropsLocale<'dsh-magica-pwa'> {
  useSettings: <T>(selector: (state: PwaDesktopState) => T) => T
  load: () => void
  update: (patch: Partial<PwaSettings>) => void
  flush: () => void
}

export function PwaDesktopSection({ t, useSettings, load, update, flush }: PwaDesktopSectionProps) {
  const loaded = useSettings(state => state.loaded)
  const status = useSettings(state => state.status)
  const error = useSettings(state => state.error)
  const settings = useSettings(state => state.settings)
  const requested = useRef(false)

  useEffect(() => {
    if (requested.current) return
    requested.current = true
    load()
  }, [load])

  if (!loaded) {
    const failed = status === 'load-error'
    return (
      <div className={cls.section}>
        <div className={cls.status} role="status" aria-live="polite" data-error={failed ? 'true' : undefined}>
          {failed ? `${t('status.loadFailed')}${error === '' ? '' : `: ${error}`}` : t('status.loading')}
        </div>
      </div>
    )
  }

  const statusText = status === 'saving'
    ? t('status.saving')
    : status === 'saved'
      ? t('status.saved')
      : status === 'save-error'
        ? `${t('status.saveFailed')}${error === '' ? '' : `: ${error}`}`
        : ''

  const setLogo = (field: 'logoLight' | 'logoDark', value: string): void => {
    update(field === 'logoLight' ? { logoLight: value } : { logoDark: value })
  }

  return (
    <div className={cls.section}>
      <div className={cls.rows}>
        <NumberField
          title={t('barHeight.title')}
          value={settings.barHeight}
          min={PWA_MIN_BAR_HEIGHT}
          max={PWA_MAX_BAR_HEIGHT}
          unit={t('unit.px')}
          t={t}
          onCommit={(value) => { update({ barHeight: value }) }}
          onFlush={flush}
        />
        <NumberField
          title={t('port.title')}
          value={settings.port}
          min={PWA_MIN_PORT}
          max={PWA_MAX_PORT}
          t={t}
          onCommit={(value) => { update({ port: value }) }}
          onFlush={flush}
        />
        <LogoFieldRow
          title={t('logoLight.title')}
          value={settings.logoLight}
          defaultLabel={t('logo.default')}
          onChange={(value) => { setLogo('logoLight', value) }}
          onFlush={flush}
        />
        <LogoFieldRow
          title={t('logoDark.title')}
          value={settings.logoDark}
          defaultLabel={t('logo.default')}
          onChange={(value) => { setLogo('logoDark', value) }}
          onFlush={flush}
        />
        <TextFieldRow
          title={t('launchCommand.title')}
          value={settings.launchCommand}
          placeholder={t('launchCommand.placeholder')}
          onChange={(value) => { update({ launchCommand: value }) }}
          onFlush={flush}
        />
      </div>
      {statusText !== '' && (
        <div
          className={cls.status}
          role="status"
          aria-live="polite"
          data-error={status === 'save-error' ? 'true' : undefined}
        >
          {statusText}
        </div>
      )}
    </div>
  )
}
