/**
 * WebSocket 事件传输：飞书长连接实时推送。
 *
 * 生命周期由调用方持有（`close()`），宿主卸载时必须显式关闭，
 * 避免留下无法回收的连接（AGENTS 的硬要求）。
 *
 * SDK 的 console 输出不落到 stdout：这里注入自定义 logger，
 * 只有 warn/error 交给 `onLog`，info/debug/trace 直接丢弃。
 *
 * @module dsh-magica-imp-lark/lark/ws
 */
export interface WsTransportOptions {
  readonly appId: string
  readonly appSecret: string
  /** 事件网关域名覆盖；缺省用 SDK 的 Feishu 域名。 */
  readonly domain?: string
  readonly onMessage: (raw: unknown) => void
  /** The bot was added to a group; `raw` is the `im.chat.member.bot.added_v1` event data. */
  readonly onBotAdded?: (raw: unknown) => void
  /** The bot was removed from a group; `raw` is the `im.chat.member.bot.deleted_v1` event data. */
  readonly onBotDeleted?: (raw: unknown) => void
  readonly onCardAction?: (raw: unknown) => unknown
  readonly onLog?: (level: 'info' | 'warn', message: string) => void
}

export interface WsTransport {
  close(): void
}

interface SdkLogger {
  fatal(...args: unknown[]): void
  error(...args: unknown[]): void
  warn(...args: unknown[]): void
  info(...args: unknown[]): void
  debug(...args: unknown[]): void
  trace(...args: unknown[]): void
}

interface SdkModule {
  WSClient: new (options: Record<string, unknown>) => { start(input: { eventDispatcher: unknown }): unknown; close?: () => void }
  EventDispatcher: new (options: Record<string, unknown>) => { register(handlers: Record<string, (data: unknown) => unknown>): unknown }
  LoggerLevel: { fatal: unknown; error: unknown; warn: unknown; info: unknown; debug: unknown; trace: unknown }
}

function textOf(args: readonly unknown[]): string {
  return args.map(arg => (typeof arg === 'string' ? arg : JSON.stringify(arg))).join(' ').slice(0, 500)
}

function loggerFor(options: WsTransportOptions): SdkLogger {
  const forward = (level: 'info' | 'warn') => (...args: unknown[]) => {
    options.onLog?.(level, textOf(args))
  }
  return {
    fatal: forward('warn'),
    error: forward('warn'),
    warn: forward('warn'),
    info: () => undefined,
    debug: () => undefined,
    trace: () => undefined,
  }
}

/** 懒加载 SDK：单测不触发网络依赖。 */
export async function startWsTransport(options: WsTransportOptions): Promise<WsTransport> {
  const sdk = await import('@larksuiteoapi/node-sdk') as unknown as SdkModule
  const logger = loggerFor(options)
  const dispatcher = new sdk.EventDispatcher({ logger, loggerLevel: sdk.LoggerLevel.warn }).register({
    'im.message.receive_v1': data => { options.onMessage(data) },
    ...(options.onBotAdded === undefined ? {} : {
      'im.chat.member.bot.added_v1': data => { options.onBotAdded?.(data) },
    }),
    ...(options.onBotDeleted === undefined ? {} : {
      'im.chat.member.bot.deleted_v1': data => { options.onBotDeleted?.(data) },
    }),
    ...(options.onCardAction === undefined ? {} : { 'card.action.trigger': data => options.onCardAction?.(data) }),
  })
  const client = new sdk.WSClient({
    appId: options.appId,
    appSecret: options.appSecret,
    ...(options.domain === undefined ? {} : { domain: options.domain }),
    logger,
    loggerLevel: sdk.LoggerLevel.warn,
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
