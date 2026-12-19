/**
 * Settings page controller: GET initial settings + staged editing + explicit save (same semantics as the official SettingsForm).
 *
 * Only `save()` writes to disk; on leaving the page the component calls `discard()` to drop unsaved changes.
 * State lives in `createSnapshotStore`; the component gets `useSettings` through the slot's `hooks`,
 * and the component itself never touches ctx or subscribes to locale.
 * @module dsh-magica-pwa/client/controller
 */
import { createSnapshotStore } from '@deepseek-ai/dsh-client-store'

import { normalizeStoredSettings, PWA_DEFAULT_SETTINGS, PWA_ROUTE, type PwaSettings } from '../shared.ts'

export type PwaSaveStatus = 'loading' | 'idle' | 'saving' | 'saved' | 'load-error' | 'save-error'

export interface PwaDesktopState {
  /** Draft currently being edited. */
  settings: PwaSettings
  /** Last successfully loaded/saved value (used for discard and dirty checks). */
  saved: PwaSettings
  loaded: boolean
  dirty: boolean
  status: PwaSaveStatus
  error: string
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

async function readPayload(response: Response): Promise<unknown> {
  const text = await response.text()
  if (text === '') return undefined
  try {
    return JSON.parse(text) as unknown
  } catch {
    throw new Error(`invalid JSON response (HTTP ${response.status})`)
  }
}

function responseError(payload: unknown, status: number): string {
  if (typeof payload === 'object' && payload !== null) {
    const message = (payload as { message?: unknown }).message
    if (typeof message === 'string' && message !== '') return message
    const error = (payload as { error?: unknown }).error
    if (typeof error === 'string' && error !== '') return error
  }
  return `HTTP ${status}`
}

function sameSettings(left: PwaSettings, right: PwaSettings): boolean {
  return left.barHeight === right.barHeight
    && left.port === right.port
    && left.logoLight === right.logoLight
    && left.logoDark === right.logoDark
    && left.launchCommand === right.launchCommand
}

export class PwaDesktopController {
  readonly store = createSnapshotStore<PwaDesktopState>({
    settings: { ...PWA_DEFAULT_SETTINGS },
    saved: { ...PWA_DEFAULT_SETTINGS },
    loaded: false,
    dirty: false,
    status: 'loading',
    error: '',
  })

  private readonly route: string
  private loading = false
  private saving = false
  private disposed = false
  private abort: AbortController | null = null

  constructor(route: string = PWA_ROUTE) {
    this.route = route
  }

  /** Initial GET; returns immediately if already loaded or loading. Failure enters load-error without an unhandled rejection. */
  load(): void {
    if (this.disposed || this.loading || this.store.getSnapshot().loaded) return
    this.loading = true
    this.store.update((draft) => {
      draft.status = 'loading'
      draft.error = ''
    })
    const controller = new AbortController()
    this.abort = controller
    void fetch(this.route, {
      method: 'GET',
      headers: { accept: 'application/json' },
      credentials: 'same-origin',
      cache: 'no-store',
      signal: controller.signal,
    })
      .then(async (response) => {
        const payload = await readPayload(response)
        if (!response.ok) throw new Error(responseError(payload, response.status))
        const settings = normalizeStoredSettings(payload)
        if (this.disposed) return
        this.store.update((draft) => {
          draft.settings = { ...settings }
          draft.saved = { ...settings }
          draft.loaded = true
          draft.dirty = false
          draft.status = 'idle'
          draft.error = ''
        })
      })
      .catch((error: unknown) => {
        if (this.disposed || controller.signal.aborted) return
        this.store.update((draft) => {
          draft.status = 'load-error'
          draft.error = errorText(error)
        })
      })
      .finally(() => {
        if (this.abort === controller) this.abort = null
        this.loading = false
      })
  }

  /** Stage an edit: only updates the local draft, never saves. Ignored before loaded. */
  update(patch: Partial<PwaSettings>): void {
    if (this.disposed || !this.store.getSnapshot().loaded) return
    this.store.update((draft) => {
      const next = { ...draft.settings, ...patch }
      if (sameSettings(draft.settings, next)) return
      draft.settings = next
      draft.dirty = !sameSettings(next, draft.saved)
      if (draft.status !== 'saving') {
        draft.status = 'idle'
        draft.error = ''
      }
    })
  }

  /** Discard unsaved changes (called when leaving the settings page). */
  discard(): void {
    if (this.disposed) return
    this.store.update((draft) => {
      if (!draft.dirty) return
      draft.settings = { ...draft.saved }
      draft.dirty = false
      if (draft.status !== 'saving') {
        draft.status = 'idle'
        draft.error = ''
      }
    })
  }

  /** Save: triggered only explicitly by the Save button at the bottom of the page. */
  save(): void {
    if (this.disposed || this.saving) return
    const snapshot = this.store.getSnapshot()
    if (!snapshot.loaded || !snapshot.dirty) return
    void this.saveLoop()
  }

  /** Abort in-flight requests (called by ctx.effect). */
  dispose(): void {
    this.disposed = true
    this.abort?.abort()
    this.abort = null
  }

  private async saveLoop(): Promise<void> {
    this.saving = true
    const payload = { ...this.store.getSnapshot().settings }
    this.store.update((draft) => {
      draft.status = 'saving'
      draft.error = ''
    })
    const controller = new AbortController()
    this.abort = controller
    try {
      const response = await fetch(this.route, {
        method: 'POST',
        headers: { accept: 'application/json', 'content-type': 'application/json' },
        credentials: 'same-origin',
        cache: 'no-store',
        body: JSON.stringify(payload),
        signal: controller.signal,
      })
      const body = await readPayload(response)
      if (!response.ok) throw new Error(responseError(body, response.status))
      const saved = normalizeStoredSettings(body)
      if (this.disposed) return
      this.store.update((draft) => {
        draft.saved = { ...saved }
        // If the user edited again while saving, keep the draft and stay dirty.
        const unchanged = sameSettings(draft.settings, payload)
        if (unchanged) draft.settings = { ...saved }
        draft.dirty = !sameSettings(draft.settings, saved)
        draft.status = unchanged ? 'saved' : 'idle'
        draft.error = ''
      })
    } catch (error) {
      if (this.disposed || controller.signal.aborted) return
      this.store.update((draft) => {
        draft.status = 'save-error'
        draft.error = errorText(error)
      })
    } finally {
      if (this.abort === controller) this.abort = null
      this.saving = false
    }
  }
}
