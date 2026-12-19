/**
 * Structural declarations of the dsh runtime surface used on the client side (same idea as
 * `shared/dsh.ts`: this repo does not install dsh dependencies, so structural types keep the code
 * compiling offline; the real implementation satisfies them at runtime).
 *
 * Shape sources:
 * - `ctx.remote.settings.describe/replace` + the `{ ok, value / error }` envelope
 *   (`packages/api/settings-controller/src/index.ts:97-139`, `ui-settings/src/client/settings-mirror.ts:183-186`)
 * - `ctx.remote.$on` (whitelist in `packages/api/remotes/src/remote-events.ts`)
 * - `ctx.slots.inject/register`, `ctx.locale.register/bind`
 * @module dsh-magica-rune/client/face
 */

/** Unified envelope for remote calls. */
export type RemoteResult<T> = { ok: true; value: T } | { ok: false; error: { message: string } }

/** One namespace in `settings.describe()`. */
export interface SettingsNamespaceView {
  ns: string
  value: unknown
  revision: number
}

/** `ctx.remote.settings`。 */
export interface RemoteSettingsFace {
  describe(): Promise<RemoteResult<{ namespaces: SettingsNamespaceView[] }>>
  replace(
    ns: string,
    section: Record<string, unknown>,
    expectedRevision?: number,
  ): Promise<RemoteResult<{ revision: number }>>
}

/** `ctx.remote`。 */
export interface RemoteFace {
  settings: RemoteSettingsFace
  $on(event: string, listener: (...args: never[]) => void): () => void
}

/** `ctx.locale`。 */
export interface LocaleFace {
  register(ns: string, dicts: { zh: Record<string, string>; en: Record<string, string> }): () => void
  bind(ns: string): (key: string, params?: Record<string, unknown>) => string
}

/** Minimal subset of `ctx.slots`. */
export interface SlotsFace {
  inject(key: string, register: () => unknown): void
  register(options: Record<string, unknown>, component: unknown): unknown
}

/** Minimal subset of the client plugin ctx. */
export interface DshContextLike {
  readonly remote: RemoteFace
  readonly locale: LocaleFace
  readonly slots: SlotsFace
  on(event: string, listener: (...args: never[]) => unknown): () => void
  effect(callback: () => (() => void) | void, label?: string): () => void
}
