/**
 * Module-level toast queue (raw u §7.1): **not a Provider**, torn down cleanly by `resetToasts()` on unmount.
 *
 * Why module-level: a Provider would make "timers still attached to the queue after the plugin unmounts" the norm,
 * whereas module-level has just one queue + one timer, and a single `resetToasts()` clears both.
 *
 * @module dsh-magica-teamwork/client/model/toast
 */

/** Toast level. */
export type ToastLevel = 'info' | 'success' | 'warn' | 'error'

/** One toast. */
export interface ToastItem {
  id: number
  level: ToastLevel
  text: string
  /** Auto-dismiss delay (0 = never auto-dismiss). */
  ttlMs: number
}

const listeners = new Set<(items: readonly ToastItem[]) => void>()
let items: ToastItem[] = []
let nextId = 1
let timer: ReturnType<typeof setTimeout> | undefined

/** Current queue (read-only snapshot). */
export function toasts(): readonly ToastItem[] {
  return items
}

/** Subscribe (returns an unsubscribe function). */
export function subscribeToasts(listener: (items: readonly ToastItem[]) => void): () => void {
  listeners.add(listener)
  listener(items)
  return () => {
    listeners.delete(listener)
  }
}

/** Notify every subscriber. */
function emit(): void {
  for (const listener of listeners) listener(items)
}

/** Schedule auto cleanup (one timer, firing at the earliest expiry). */
function schedule(): void {
  if (timer !== undefined) {
    clearTimeout(timer)
    timer = undefined
  }
  const withTtl = items.filter(item => item.ttlMs > 0)
  if (withTtl.length === 0) return
  const minTtl = Math.min(...withTtl.map(item => item.ttlMs))
  const handle = setTimeout(() => {
    timer = undefined
    items = items.filter(item => item.ttlMs === 0 || item.ttlMs > minTtl)
    emit()
    schedule()
  }, minTtl) as ReturnType<typeof setTimeout> & { unref?: () => void }
  // Do not keep the process alive under Node; browsers have no unref
  handle.unref?.()
  timer = handle
}

/** Push one toast. */
export function toast(text: string, options: { level?: ToastLevel; ttlMs?: number } = {}): ToastItem {
  const item: ToastItem = {
    id: nextId++,
    level: options.level ?? 'info',
    text,
    ttlMs: options.ttlMs ?? 4000,
  }
  items = [...items, item]
  emit()
  schedule()
  return item
}

/** Manually dismiss one toast. */
export function dismissToast(id: number): void {
  const before = items.length
  items = items.filter(item => item.id !== id)
  if (items.length !== before) {
    emit()
    schedule()
  }
}

/** Clear everything (called on unmount, per the teardown rule in raw u §7.1). */
export function resetToasts(): void {
  if (timer !== undefined) {
    clearTimeout(timer)
    timer = undefined
  }
  items = []
  nextId = 1
  emit()
}

/** Test/diagnostic: whether a timer is still pending. */
export function toastTimerPending(): boolean {
  return timer !== undefined
}
