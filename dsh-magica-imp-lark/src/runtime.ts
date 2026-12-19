/**
 * lark app runtime: one long connection per app (multiple assistants coexist).
 *
 * @module dsh-magica-imp-lark/runtime
 */
export interface LarkTransport {
  close(): void
}

export interface LarkRuntimeOptions {
  readonly resolveSecret: (appId: string) => string | undefined
  readonly createTransport: (appId: string, secret: string) => Promise<LarkTransport>
  readonly log?: (level: 'info' | 'warn', event: string, detail: string) => void
}

export class LarkRuntime {
  private readonly options: LarkRuntimeOptions
  private readonly active = new Map<string, LarkTransport>()
  private readonly connecting = new Map<string, Promise<boolean>>()
  private readonly errors = new Map<string, string>()

  constructor(options: LarkRuntimeOptions) {
    this.options = options
  }

  isConnected(appId: string): boolean {
    return this.active.has(appId)
  }

  errorOf(appId: string): string | undefined {
    return this.errors.get(appId)
  }

  connectedIds(): string[] {
    return [...this.active.keys()]
  }

  async connect(appId: string): Promise<boolean> {
    if (this.active.has(appId)) return true
    const inflight = this.connecting.get(appId)
    if (inflight !== undefined) return await inflight
    const promise = (async () => {
      try {
        const secret = this.options.resolveSecret(appId)
        if (secret === undefined) {
          this.errors.set(appId, `no secret for ${appId}`)
          return false
        }
        const transport = await this.options.createTransport(appId, secret)
        this.active.set(appId, transport)
        this.errors.delete(appId)
        this.options.log?.('info', 'lark-connected', appId)
        return true
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        this.errors.set(appId, message)
        this.options.log?.('warn', 'lark-connect-failed', `${appId}: ${message}`)
        return false
      } finally {
        this.connecting.delete(appId)
      }
    })()
    this.connecting.set(appId, promise)
    return await promise
  }

  disconnect(appId: string): void {
    const transport = this.active.get(appId)
    if (transport === undefined) return
    this.active.delete(appId)
    try {
      transport.close()
      this.options.log?.('info', 'lark-disconnected', appId)
    } catch (error) {
      this.options.log?.('warn', 'lark-disconnect-failed', error instanceof Error ? error.message : String(error))
    }
  }

  disconnectAll(): void {
    for (const appId of [...this.active.keys()]) this.disconnect(appId)
  }

  /**
   * Reconnect one app.
   *
   * Load connects every configured app on its own connection, so this must not disturb the
   * others: `connectOnly` (which dropped every other connection) made a single "reconnect"
   * leave all other assistants offline until the plugin reloaded.
   */
  async reconnect(appId: string): Promise<boolean> {
    this.disconnect(appId)
    return await this.connect(appId)
  }
}
