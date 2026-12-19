/**
 * Full-page "Settings → PWA Desktop" settings.
 *
 * The layout follows neighboring plugin settings pages: section title + description at the top, setting rows in the middle,
 * and a Save button at the bottom (same as the official `SettingsForm` footer: only Save writes to disk, leaving the page discards the draft).
 * Components never touch ctx: `t` comes from the slot's `locale: NS`, and state and writes come from the slot `inject`'s
 * `hooks.settings` (useSettings) and `load / update / save / discard`.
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
  save: () => void
  discard: () => void
}

export function PwaDesktopSection({ t, useSettings, load, update, save, discard }: PwaDesktopSectionProps) {
  const loaded = useSettings(state => state.loaded)
  const status = useSettings(state => state.status)
  const error = useSettings(state => state.error)
  const settings = useSettings(state => state.settings)
  const dirty = useSettings(state => state.dirty)
  const requested = useRef(false)
  const discardRef = useRef(discard)
  discardRef.current = discard

  useEffect(() => {
    if (requested.current) return
    requested.current = true
    load()
  }, [load])

  // Official SettingsForm semantics: leaving the page discards all unsaved changes.
  useEffect(() => () => { discardRef.current() }, [])

  const header = (
    <div className={cls.header}>
      <h2 className={cls.heading}>{t('nav')}</h2>
      <p className={cls.desc}>{t('desc')}</p>
    </div>
  )

  if (!loaded) {
    const failed = status === 'load-error'
    return (
      <div className={cls.section}>
        {header}
        <div className={cls.status} role="status" aria-live="polite" data-error={failed ? 'true' : undefined}>
          {failed ? `${t('status.loadFailed')}${error === '' ? '' : `: ${error}`}` : t('status.loading')}
        </div>
      </div>
    )
  }

  const saving = status === 'saving'
  const statusText = saving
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
      {header}
      <div className={cls.rows}>
        <NumberField
          title={t('barHeight.title')}
          value={settings.barHeight}
          min={PWA_MIN_BAR_HEIGHT}
          max={PWA_MAX_BAR_HEIGHT}
          unit={t('unit.px')}
          t={t}
          onCommit={(value) => { update({ barHeight: value }) }}
        />
        <NumberField
          title={t('port.title')}
          value={settings.port}
          min={PWA_MIN_PORT}
          max={PWA_MAX_PORT}
          t={t}
          onCommit={(value) => { update({ port: value }) }}
        />
        <LogoFieldRow
          title={t('logoLight.title')}
          value={settings.logoLight}
          defaultLabel={t('logo.default')}
          onChange={(value) => { setLogo('logoLight', value) }}
        />
        <LogoFieldRow
          title={t('logoDark.title')}
          value={settings.logoDark}
          defaultLabel={t('logo.default')}
          onChange={(value) => { setLogo('logoDark', value) }}
        />
        <TextFieldRow
          title={t('launchCommand.title')}
          value={settings.launchCommand}
          placeholder={t('launchCommand.placeholder')}
          onChange={(value) => { update({ launchCommand: value }) }}
        />
      </div>
      <div className={cls.footer}>
        {statusText !== '' && (
          <p
            className={cls.footerText}
            role="status"
            aria-live="polite"
            data-error={status === 'save-error' ? 'true' : undefined}
          >
            {statusText}
          </p>
        )}
        <button
          type="button"
          className={cls.save}
          disabled={!dirty || saving}
          onClick={() => { save() }}
        >
          {saving ? t('status.saving') : t('save')}
        </button>
      </div>
    </div>
  )
}
