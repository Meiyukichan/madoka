/**
 * 设置页控制器：GET 初始设置 + 暂存编辑 + 显式保存（与官方 SettingsForm 语义一致）。
 *
 * 只有 `save()` 会写盘；离开页面时组件调用 `discard()` 丢弃未保存的修改。
 * 状态放在 `createSnapshotStore` 里，组件通过 slot 的 `hooks` 拿 `useSettings`；
 * 组件本身不碰 ctx、不订阅 locale。
 * @module dsh-magica-pwa/client/controller
 */
import { createSnapshotStore } from '@deepseek-ai/dsh-client-store'

import { normalizeStoredSettings, PWA_DEFAULT_SETTINGS, PWA_ROUTE, type PwaSettings } from '../shared.ts'

export type PwaSaveStatus = 'loading' | 'idle' | 'saving' | 'saved' | 'load-error' | 'save-error'

export interface PwaDesktopState {
  /** 当前编辑中的草稿。 */
  settings: PwaSettings
  /** 最近一次加载/保存成功的值（discard 与 dirty 判定用）。 */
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

  /** 初始 GET；已加载或正在加载时直接返回。失败进入 load-error，不产生未处理 rejection。 */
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

  /** 暂存编辑：只改本地草稿，不保存。loaded 之前忽略。 */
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

  /** 丢弃未保存的修改（离开设置页时调用）。 */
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

  /** 保存：只由页面底部的保存按钮显式触发。 */
  save(): void {
    if (this.disposed || this.saving) return
    const snapshot = this.store.getSnapshot()
    if (!snapshot.loaded || !snapshot.dirty) return
    void this.saveLoop()
  }

  /** 中止在飞请求（由 ctx.effect 调用）。 */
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
        // 保存期间用户若又改了，保留草稿并保持 dirty。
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
