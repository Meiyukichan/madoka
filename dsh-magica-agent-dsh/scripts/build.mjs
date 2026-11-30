/**
 * Build agent-dsh host half: one ESM bundle, DSH/spellbook packages external.
 * @module dsh-magica-agent-dsh/scripts/build
 */
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const cli = fileURLToPath(new URL('../node_modules/esbuild/bin/esbuild', import.meta.url))
const EXTERNALS = ['@deepseek-ai/*', '@meiyukichan/*']

const result = spawnSync(process.execPath, [
  cli,
  'src/index.ts',
  '--bundle',
  '--format=esm',
  '--platform=node',
  '--target=node22',
  '--minify',
  '--legal-comments=none',
  '--outfile=lib/index.js',
  ...EXTERNALS.flatMap(name => [`--external:${name}`]),
], { stdio: 'inherit' })

if (result.status !== 0) process.exit(result.status ?? 1)
