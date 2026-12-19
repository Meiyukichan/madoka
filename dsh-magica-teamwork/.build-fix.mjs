/** Teamwork packaging fix: add the client artifact (component library) so the published package's `./client` really works. */
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs'

// 1) Add the client bundle to the build script (ESM + only react as an external dependency)
{
  const file = 'scripts/build.mjs'
  let text = readFileSync(file, 'utf8')
  if (!text.includes('async function bundleClient()')) {
    text = text.replace('function declarations() {', `/**
 * Component library artifact: \`lib/client.js\` (ESM) + declarations.
 *
 * Why it must be built separately: \`exports["./client"]\` points at it; shipping only \`src/client\` source
 * may not compile TSX inside node_modules in every consumer's bundler (we've hit this in this repo).
 */
async function bundleClient() {
  const result = await build({
    entryPoints: [join(ROOT, 'src/client/index.ts')],
    outfile: join(ROOT, 'lib/client.js'),
    bundle: true,
    platform: 'browser',
    format: 'esm',
    target: 'es2022',
    minify: true,
    sourcemap: false,
    legalComments: 'none',
    jsx: 'automatic',
    // react is provided by the host (peerDependencies), so do not bundle it
    external: ['react', 'react/jsx-runtime', 'react-dom'],
    logLevel: 'info',
  })
  if (result.errors.length) throw new Error('esbuild 打包 client 失败')
}

function declarations() {`)
    text = text.replace('await bundle()\ndeclarations()', 'await bundle()\nawait bundleClient()\nclientDeclarations()\ndeclarations()')
    text = text.replace("console.log('产物：lib/index.js（压缩） + lib/index.d.ts')", "console.log('产物：lib/index.js + lib/index.d.ts + lib/client.js + lib/client.d.ts')")
    // Client declarations: separate tsc run (reusing the client config, declarations only)
    if (!text.includes('function clientDeclarations()')) {
      text = text.replace('function declarations() {', `function clientDeclarations() {
  const out = join(ROOT, '.dts-client')
  rmSync(out, { recursive: true, force: true })
  execFileSync(process.execPath, [
    join(ROOT, 'node_modules/typescript/bin/tsc'),
    '-p', 'tsconfig.client.json',
    '--declaration',
    '--emitDeclarationOnly',
    '--outDir', out,
  ], { cwd: ROOT, stdio: 'inherit' })
  const built = join(out, 'index.d.ts')
  if (existsSync(built)) {
    writeFileSync(join(ROOT, 'lib/client.d.ts'), readFileSync(built, 'utf8'), 'utf8')
  }
  rmSync(out, { recursive: true, force: true })
}

function declarations() {`)
    }
    writeFileSync(file, text)
  }
}

// 2) Point exports at the built artifacts
{
  const file = 'package.json'
  const pkg = JSON.parse(readFileSync(file, 'utf8'))
  pkg.exports['./client'] = {
    types: './lib/client.d.ts',
    default: './lib/client.js',
  }
  pkg.files = ['lib', 'docs', 'README.md']
  writeFileSync(file, `${JSON.stringify(pkg, null, 2)}\n`)
  console.log('exports["./client"] →', JSON.stringify(pkg.exports['./client']))
}
console.log('patched teamwork build')
