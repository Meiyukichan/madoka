/**
 * E2E entry: start (or reuse) a dev instance, then run specs with `node --test`.
 *
 * Why one process manages the server and config:
 * - A dsh per spec would fight over ports;
 * - **Rewriting the profile patch mid-run makes the loader change revision**, and the running
 *   page hits optimistic-lock conflicts (observed: a `restore()` between specs makes later disk
 *   writes fail silently). So snapshot/restore happens only once here; specs never touch files.
 *
 * Usage:
 *   pnpm e2e                                                  # find a free port and start a dev instance
 *   DSH_E2E_URL=http://127.0.0.1:3082/?token=... pnpm e2e      # reuse a running instance
 *   DSH_E2E_CHROMIUM=/path/to/chrome pnpm e2e                  # pick a Chromium
 *   DSH_E2E_PROFILE=web pnpm e2e                               # use another profile (default dev)
 * @module dsh-magica-rune/e2e/run
 */

import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { ensureLiveAgent, snapshotPatch, startServer } from './harness.mjs'

const ALL = ['style', 'toggle', 'scope', 'search', 'skills', 'matrix']
const chosen = process.env.DSH_E2E_ONLY === undefined ? ALL : process.env.DSH_E2E_ONLY.split(',')
const SPECS = chosen.map(name => fileURLToPath(new URL(`./${name}.test.mjs`, import.meta.url)))

const restorePatch = snapshotPatch()
const server = await startServer()
console.log(`[e2e] server: ${server.url}`)
console.log(`[e2e] profile patch: 已快照，结束后原样写回`)
// 0.2 tools are registered per session (agent): with no live agent the ability catalog is empty
// and every wait for `.rune-pill` times out. Send one message first to create the agent.
const agentHost = await ensureLiveAgent(server.url)
console.log(`[e2e] live agent: 已就绪`)

let exitCode = 1
try {
  exitCode = await new Promise((resolve, reject) => {
    const child = spawn(
      process.execPath,
      ['--test', '--test-concurrency=1', '--test-reporter=spec', ...SPECS],
      { stdio: 'inherit', env: { ...process.env, DSH_E2E_URL: server.url } },
    )
    child.once('exit', code => resolve(code ?? 1))
    child.once('error', reject)
  })
} finally {
  await agentHost.close()
  await server.stop()
  if (process.env.DSH_E2E_KEEP_PATCH === '1') console.log('[e2e] DSH_E2E_KEEP_PATCH=1，保留 patch 现场')
  else { restorePatch(); console.log('[e2e] profile patch 已还原') }
}

process.exit(exitCode)
