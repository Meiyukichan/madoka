/**
 * 空转指定秒数后退出，用于给 goal 轮次之间留间隔，避免频繁注入。
 * 用法：node tools/idle.mjs [秒数，默认 30]
 */
const seconds = Number(process.argv[2] ?? 30)
const ms = Number.isFinite(seconds) && seconds > 0 ? seconds * 1000 : 30_000
console.log(`[idle] ${(ms / 1000).toFixed(0)}s`)
await new Promise(resolve => setTimeout(resolve, ms))
console.log('[idle] done')
