/**
 * lark 应用运行时：按 appId 建立/关闭长连接，支持切换与重连。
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
  private active: { appId: string; transport: LarkTransport } | undefined
  private connecting: Promise<boolean> | undefined
  private error: string | undefined

  constructor(options: LarkRuntimeOptions) {
    this.options = options
  }

  get appId(): string | undefined {
    return this.active?.appId
  }

  get connected(): boolean {
    return this.active !== undefined
  }

  get lastError(): string | undefined {
    return this.error
  }

  async connect(appId: string): Promise<boolean> {
    if (this.active?.appId === appId) return true
    if (this.active !== undefined) this.disconnect()
    this.connecting ??= (async () => {
      try {
        const secret = this.options.resolveSecret(appId)
        if (secret === undefined) {
          this.error = `no secret for ${appId}`
          return false
        }
        const transport = await this.options.createTransport(appId, secret)
        this.active = { appId, transport }
        this.error = undefined
        this.options.log?.('info', 'lark-connected', appId)
        return true
      } catch (error) {
        this.error = error instanceof Error ? error.message : String(error)
        this.options.log?.('warn', 'lark-connect-failed', this.error)
        return false
      } finally {
        this.connecting = undefined
      }
    })()
    return await this.connecting
  }

  disconnect(): void {
    const active = this.active
    this.active = undefined
    try {
      active?.transport.close()
      if (active !== undefined) this.options.log?.('info', 'lark-disconnected', active.appId)
    } catch (error) {
      this.options.log?.('warn', 'lark-disconnect-failed', error instanceof Error ? error.message : String(error))
    }
  }

  async reconnect(): Promise<boolean> {
    const appId = this.active?.appId
    this.disconnect()
    return appId === undefined ? false : await this.connect(appId)
  }
}
