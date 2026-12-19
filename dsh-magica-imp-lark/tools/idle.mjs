/**
 * Sleep for the given seconds then exit, to space out goal rounds and avoid frequent injection.
 * Usage: node tools/idle.mjs [seconds, default 30]
 */
const seconds = Number(process.argv[2] ?? 30)
const ms = Number.isFinite(seconds) && seconds > 0 ? seconds * 1000 : 30_000
console.log(`[idle] ${(ms / 1000).toFixed(0)}s`)
await new Promise(resolve => setTimeout(resolve, ms))
console.log('[idle] done')
