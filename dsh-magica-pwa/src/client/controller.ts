/**
 * 设置页控制器：GET 初始设置 + 防抖 POST 保存 + 单飞队列。
 *
 * 状态放在 `createSnapshotStore` 里，组件通过 slot 的 `hooks` 拿 `useSettings`；
 * 定时器在 `ctx.effect` 的 dispose 路径里统一清理，组件本身不碰 ctx、不订阅 locale。
 * @module dsh-magica-pwa/client/controller
 */
import { createSnapshotStore } from '@deepseek-ai/dsh-client-store'

import { normalizeStoredSettings, PWA_DEFAULT_SETTINGS, PWA_ROUTE, type PwaSettings } from '../shared.ts'

export type PwaSaveStatus = 'loading' | 'idle' | 'saving' | 'saved' | 'load-error' | 'save-error'

export interface PwaDesktopState {
  settings: PwaSettings
  loaded: boolean
  status: PwaSaveStatus
  error: string
}

const SAVE_DEBOUNCE_MS = 500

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
    loaded: false,
    status: 'loading',
    error: '',
  })

  private readonly route: string
  private pending: PwaSettings | null = null
  private timer: ReturnType<typeof setTimeout> | null = null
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
          draft.settings = settings
          draft.loaded = true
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

  /** 本地立即回显 + 防抖保存。loaded 之前忽略（页面此时也没有可编辑控件）。 */
  update(patch: Partial<PwaSettings>): void {
    if (this.disposed || !this.store.getSnapshot().loaded) return
    const current = this.store.getSnapshot().settings
    const next = { ...current, ...patch }
    if (sameSettings(current, next)) return
    this.store.update((draft) => {
      draft.settings = next
      draft.status = 'saving'
      draft.error = ''
    })
    this.pending = next
    this.schedule()
  }

  /** 立即落盘（blur / Enter 用）。 */
  flushNow(): void {
    if (this.timer !== null) {
      clearTimeout(this.timer)
      this.timer = null
    }
    void this.saveLoop()
  }

  /** 取消定时器、中止在飞请求（由 ctx.effect 调用）。 */
  dispose(): void {
    this.disposed = true
    if (this.timer !== null) {
      clearTimeout(this.timer)
      this.timer = null
    }
    this.pending = null
    this.abort?.abort()
    this.abort = null
  }

  private schedule(): void {
    if (this.timer !== null) clearTimeout(this.timer)
    this.timer = setTimeout(() => {
      this.timer = null
      void this.saveLoop()
    }, SAVE_DEBOUNCE_MS)
  }

  private async saveLoop(): Promise<void> {
    if (this.disposed || this.saving) return
    this.saving = true
    try {
      while (this.pending !== null && !this.disposed) {
        const payload = this.pending
        this.pending = null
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
          const noNewerEdit = this.pending === null
          this.store.update((draft) => {
            if (noNewerEdit) draft.settings = saved
            draft.status = noNewerEdit ? 'saved' : 'saving'
            draft.error = ''
          })
        } catch (error) {
          if (this.disposed || controller.signal.aborted) return
          this.pending = null
          this.store.update((draft) => {
            draft.status = 'save-error'
            draft.error = errorText(error)
          })
          break
        } finally {
          if (this.abort === controller) this.abort = null
        }
      }
    } finally {
      this.saving = false
    }
  }
}
