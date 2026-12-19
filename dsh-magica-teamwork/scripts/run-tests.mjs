/**
 * Test entry: run `lib-tests/tests/*.test.js` through node:test's programmatic API.
 *
 * Why not `node --test <glob>`:
 *  - Windows cmd does not expand globs, so `--test` receives a literal wildcard and errors
 *  - `--test` spawns one child process per file by default, and spawn hits EPERM under this machine's sandbox
 * Here we use `isolation: 'none'` to run every case in the **same process**.
 */
import { readdirSync } from 'node:fs'
import { join } from 'node:path'
import { run } from 'node:test'
import { spec } from 'node:test/reporters'

const dir = 'lib-tests/tests'
// Unit tests exercise castboardLog; keep their fake `boom`/network fixtures out of the real log file.
process.env.DSH_TEAMWORK_NO_LOG = '1'
let files
try {
  files = readdirSync(dir)
    .filter((f) => f.endsWith('.test.js'))
    .sort()
    .map((f) => join(dir, f))
} catch {
  console.error(`找不到 ${dir}，请先执行：node ./node_modules/typescript/bin/tsc -p tsconfig.tests.json`)
  process.exit(1)
}

if (files.length === 0) {
  console.error(`${dir} 下没有测试文件`)
  process.exit(1)
}

console.log(`运行 ${files.length} 个测试文件（同进程，isolation: none）\n`)
const stream = run({ files, isolation: 'none', concurrency: 1 })
stream.compose(new spec()).pipe(process.stdout)
