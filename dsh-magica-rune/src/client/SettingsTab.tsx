/** "Settings" tab: official UI plugin switches + reminder threshold (both use host memory/patch channels). */
import { useEffect, useState } from 'react'
import {
  IconChevronDownOutlineRegular, IconChevronUpOutlineRegular, Switch,
} from '@deepseek-ai/dsh-client-ui-primitives'

interface PanelRow {
  id: string
  label: string
  hint: string
  disabled: boolean | null
}

interface PanelsPayload {
  plugins?: PanelRow[]
  nudgeEveryCalls?: number
}

/** Display text for each switch (host only gives id/state; text comes from i18n). */
const PANEL_KEYS: ReadonlyArray<{ id: string; title: string; hint: string }> = [
  { id: 'ui-plugin-manager', title: 'panel.plugins', hint: 'panel.pluginsHint' },
  { id: 'entry-customization', title: 'panel.more', hint: 'panel.moreHint' },
  { id: 'ui-schedule', title: 'panel.schedule', hint: 'panel.scheduleHint' },
  { id: 'ui-settings-account', title: 'panel.accountPage', hint: 'panel.accountPageHint' },
  { id: 'account-controller', title: 'panel.accountRpc', hint: 'panel.accountRpcHint' },
  { id: 'deepseek-account', title: 'panel.accountHost', hint: 'panel.accountHostHint' },
  // Telemetry / feedback / session-log upload
  { id: 'desktop-product-telemetry', title: 'panel.telemetryHost', hint: 'panel.telemetryHostHint' },
  { id: 'product-analytics', title: 'panel.analyticsClient', hint: 'panel.analyticsClientHint' },
  { id: 'session-log-deepseek', title: 'panel.sessionLogUpload', hint: 'panel.sessionLogUploadHint' },
  { id: 'ui-settings-session-log', title: 'panel.sessionLogUi', hint: 'panel.sessionLogUiHint' },
  { id: 'message-feedback', title: 'panel.feedbackHost', hint: 'panel.feedbackHostHint' },
  { id: 'ui-message-feedback', title: 'panel.feedbackUi', hint: 'panel.feedbackUiHint' },
]

async function readState(): Promise<PanelsPayload | undefined> {
  try {
    const response = await fetch('/rune-ability/panels', { headers: { accept: 'application/json' } })
    if (!response.ok) return undefined
    return (await response.json()) as PanelsPayload
  } catch {
    return undefined
  }
}

/**
 * Settings view: the top half has the official UI plugin switches (writes the profile patch); the
 * bottom half is the reminder threshold (memory update + deferred persistence).
 * @param props - Only `t` is used.
 */
export function SettingsTab({ t, useEveryToolCalls, setEveryToolCalls }: {
  t: (key: string, params?: Record<string, string>) => string
  /** Store shared with the nudge controller: preserves values the user just changed across tab remounts. */
  useEveryToolCalls: <R>(selector: (state: { everyToolCalls: number }) => R) => R
  setEveryToolCalls: (value: number) => void
}) {
  const [panels, setPanels] = useState<PanelRow[] | undefined>(undefined)
  const [busy, setBusy] = useState<string | null>(null)
  const [failed, setFailed] = useState<string | null>(null)
  const every = useEveryToolCalls(state => state.everyToolCalls)

  useEffect(() => {
    let alive = true
    void readState().then(payload => {
      if (!alive || payload === undefined) return
      setPanels(payload.plugins ?? [])
    })
    return () => { alive = false }
  }, [])

  const toggle = (id: string, enabled: boolean): void => {
    setBusy(id)
    setFailed(null)
    void fetch('/rune-ability/panels', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ id, enabled }),
    })
      .then(async response => {
        if (!response.ok) throw new Error(String(response.status))
        setPanels(current => current?.map(row => (row.id === id ? { ...row, disabled: !enabled } : row)))
      })
      .catch(() => { setFailed(id) })
      .finally(() => { setBusy(null) })
  }

  const commitEvery = (next: number): void => {
    const clamped = Math.min(100, Math.max(1, Math.round(next)))
    if (clamped === every) return
    setEveryToolCalls(clamped)
  }

  return (
    <div>
      <div className="rune-setting-row">
        <div className="rune-setting-text">
          <div className="rune-setting-title">{t('panel.section')}</div>
          <div className="rune-setting-desc">{t('panel.sectionDesc')}</div>
        </div>
      </div>

      {panels === undefined
        ? <div className="rune-setting-desc" style={{ padding: '12px 0' }}>{t('loading')}</div>
        : PANEL_KEYS.map(key => {
          const row = panels.find(item => item.id === key.id)
          // A missing field (old host / no override) is treated as "off by default": 5 of these 6
          // are off by default; only the account host is on by default, and the host's
          // effectivePanelDisabled explicitly returns false for it.
          const disabled = row?.disabled !== false
          return (
            <div key={key.id} className="rune-setting-row">
              <div className="rune-setting-text">
                <div className="rune-setting-title">{t(key.title)}</div>
                <div className="rune-setting-desc">{t(key.hint)}</div>
                {failed === key.id && <div className="rune-setting-error" role="alert">{t('panel.saveFailed')}</div>}
              </div>
              <Switch
                checked={!disabled}
                disabled={busy === key.id}
                label={t(key.title)}
                onChange={(next: boolean) => { toggle(key.id, next) }}
              />
            </div>
          )
        })}

      <div className="rune-setting-row">
        <div className="rune-setting-text">
          <div className="rune-setting-title">{t('nudge.title')}</div>
          <div className="rune-setting-desc">{t('nudge.description')}</div>
        </div>
        <div className="rune-setting-control">
          <div className="rune-stepper">
            <span className="rune-stepper-value">{every}</span>
            <span className="rune-stepper-arrows">
              <button type="button" className="rune-stepper-arrow" aria-label={t('nudge.increase')}
                disabled={every >= 100} onClick={() => { commitEvery(every + 1) }}>
                <IconChevronUpOutlineRegular size={9} />
              </button>
              <button type="button" className="rune-stepper-arrow" aria-label={t('nudge.decrease')}
                disabled={every <= 1} onClick={() => { commitEvery(every - 1) }}>
                <IconChevronDownOutlineRegular size={9} />
              </button>
            </span>
          </div>
          <span className="rune-stepper-unit">{t('nudge.unit')}</span>
        </div>
      </div>
    </div>
  )
}
