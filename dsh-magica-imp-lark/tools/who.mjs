/**
 * Dev diagnostics: who is running castboard (the holder of the storage lease), and the ports each dsh process occupies.
 *
 * Background: castboard task execution only happens in the **lease holder** process. With `web` (3080) and
 * `dsh dev` (3085) running at once, only the process that got the lease first actually starts assistant sessions; the other process sees
 * "messages go in but tasks do not move", which is easily mistaken for a plugin bug.
 *
 * Usage: node tools/who.mjs [ports...]
 */
import { readFileSync } from 'node:fs'
import { execSync } from 'node:child_process'
import { join } from 'node:path'
import { homedir } from 'node:os'

const leaseFile = join(homedir(), '.dsh', 'storages', 'castboard', 'castboard.pid')

function readLease() {
  try {
    return JSON.parse(readFileSync(leaseFile, 'utf8'))
  } catch {
    return undefined
  }
}

function portOf(pid) {
  try {
    const out = execSync('netstat -ano -p tcp', { encoding: 'utf8' })
    const ports = new Set()
    for (const line of out.split('\n')) {
      if (!line.includes('LISTENING')) continue
      const cols = line.trim().split(/\s+/)
      const local = cols[1] ?? ''
      const owner = Number(cols[4])
      if (owner !== pid || !local.includes(':')) continue
      ports.add(local.slice(local.lastIndexOf(':') + 1))
    }
    return [...ports].join(', ') || '(no listening port)'
  } catch {
    return '(netstat failed)'
  }
}

const lease = readLease()
if (lease === undefined) {
  console.log('castboard lease: (none) —— 还没有进程认领，下一个启动的 dsh 会拿到')
} else {
  const age = Math.round((Date.now() - Number(lease.heartbeatAt ?? 0)) / 1000)
  console.log(`castboard lease: pid=${lease.pid} since=${new Date(Number(lease.since ?? 0)).toLocaleString()}`
    + ` heartbeat=${age}s ago ports=${portOf(Number(lease.pid))}`)
  if (age > 60) console.log('  ⚠ 心跳过期：持有者可能已经挂了，重启任意 dsh 进程即可接管')
}

const wanted = process.argv.slice(2)
const ports = wanted.length > 0 ? wanted : ['3080', '3085']
for (const port of ports) {
  try {
    const out = execSync(`netstat -ano -p tcp | findstr :${port}`, { encoding: 'utf8' })
    const listen = out.split('\n').find(line => line.includes('LISTENING'))
    if (listen === undefined) {
      console.log(`port ${port}: (nobody)`)
      continue
    }
    const pid = Number(listen.trim().split(/\s+/)[4])
    console.log(`port ${port}: pid=${pid}${lease !== undefined && Number(lease.pid) === pid ? '  ← 租约持有者（会真的执行任务）' : ''}`)
  } catch {
    console.log(`port ${port}: (nobody)`)
  }
}
