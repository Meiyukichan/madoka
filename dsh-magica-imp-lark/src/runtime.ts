/**
 * lark 的单应用运行时：连接/断开长连接，并暴露给设置页 API 使用。
 *
 * @module dsh-magica-imp-lark/runtime
 */
export interface LarkTransport {
  close(): void
}

export interface LarkRuntimeOptions {
  readonly appId: string
  readonly createTransport: () => Promise<LarkTransport>
  readonly log?: (level: 'info' | 'warn', event: string, detail: string) => void
}

export class LarkRuntime {
  private readonly options: LarkRuntimeOptions
  private transport: LarkTransport | undefined
  private connecting: Promise<boolean> | undefined
  private error: string | undefined

  constructor(options: LarkRuntimeOptions) {
    this.options = options
  }

  get connected(): boolean {
    return this.transport !== undefined
  }

  get lastError(): string | undefined {
    return this.error
  }

  async connect(): Promise<boolean> {
    if (this.transport !== undefined) return true
    this.connecting ??= (async () => {
      try {
        this.transport = await this.options.createTransport()
        this.error = undefined
        this.options.log?.('info', 'lark-connected', this.options.appId)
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
    const transport = this.transport
    this.transport = undefined
    try {
      transport?.close()
      this.options.log?.('info', 'lark-disconnected', this.options.appId)
    } catch (error) {
      this.options.log?.('warn', 'lark-disconnect-failed', error instanceof Error ? error.message : String(error))
    }
  }

  async reconnect(): Promise<boolean> {
    this.disconnect()
    return await this.connect()
  }
}
