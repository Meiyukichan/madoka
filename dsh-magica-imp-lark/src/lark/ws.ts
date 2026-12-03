/**
 * WebSocket 事件传输：飞书长连接实时推送。
 *
 * 生命周期由调用方持有（`close()`），宿主卸载时必须显式关闭，
 * 避免留下无法回收的连接（AGENTS 的硬要求）。
 *
 * @module dsh-magica-imp-lark/lark/ws
 */
export interface WsTransportOptions {
  readonly appId: string
  readonly appSecret: string
  readonly onMessage: (raw: unknown) => void
  readonly onCardAction?: (raw: unknown) => unknown
  readonly loggerLevel?: 'info' | 'warn' | 'error'
}

export interface WsTransport {
  close(): void
}

interface SdkModule {
  WSClient: new (options: Record<string, unknown>) => { start(input: { eventDispatcher: unknown }): unknown; close?: () => void }
  EventDispatcher: new (options: Record<string, unknown>) => { register(handlers: Record<string, (data: unknown) => unknown>): unknown }
  LoggerLevel: { info: unknown; warn: unknown; error: unknown }
}

/** 懒加载 SDK：单测不触发网络依赖。 */
export async function startWsTransport(options: WsTransportOptions): Promise<WsTransport> {
  const sdk = await import('@larksuiteoapi/node-sdk') as unknown as SdkModule
  const dispatcher = new sdk.EventDispatcher({}).register({
    'im.message.receive_v1': data => { options.onMessage(data) },
    ...(options.onCardAction === undefined ? {} : { 'card.action.trigger': data => options.onCardAction?.(data) }),
  })
  const client = new sdk.WSClient({
    appId: options.appId,
    appSecret: options.appSecret,
    loggerLevel: sdk.LoggerLevel[options.loggerLevel ?? 'warn'],
  })
  client.start({ eventDispatcher: dispatcher })
  return {
    close: () => {
      try {
        client.close?.()
      } catch {
        // 已关闭
      }
    },
  }
}
