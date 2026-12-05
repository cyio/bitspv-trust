/**
 * Build the standalone recovery page into ONE self-contained HTML file.
 *
 *   npm run build:offline  ->  public/bitspv-trust-offline.html
 *
 * The user keeps this file next to their backup, so it must run with no server,
 * no build step and no network. Both the script and the stylesheet are inlined
 * into the shell, whose CSP is deliberately narrow. `src/client/api.ts` is NOT
 * bundled: this page must never be able to reach the network.
 *
 * The build id is derived from the SOURCE (not the clock), so two builds of
 * identical inputs produce identical bytes and a published sha256 actually
 * means something.
 */

import { createHash } from 'node:crypto'
import { mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { basename, dirname, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import { build } from 'esbuild'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const shellPath = resolve(root, 'src/offline/shell.html')
const outPath = resolve(root, 'public/bitspv-trust-offline.html')

function sourceDigest (paths: string[]): string {
  const hash = createHash('sha256')
  const add = (full: string): void => {
    hash.update(relative(root, full))
    hash.update(readFileSync(full))
  }
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir).sort()) {
      const full = join(dir, entry)
      if (statSync(full).isDirectory()) walk(full)
      else if (/\.(ts|css|html)$/.test(entry)) add(full)
    }
  }
  for (const path of paths) {
    const full = resolve(root, path)
    if (statSync(full).isDirectory()) walk(full)
    else add(full)
  }
  return hash.digest('hex').slice(0, 12)
}

// Only what is actually in the bundle: core + offline + their shared helpers and CSS.
const buildId = sourceDigest([
  'src/core',
  'src/offline',
  'src/shared',
  'src/client/style.css'
])

const shell = readFileSync(shellPath, 'utf8')
const notices = readFileSync(resolve(root, 'THIRD-PARTY-NOTICES.md'), 'utf8')
if (notices.includes('-->')) throw new Error('THIRD-PARTY-NOTICES.md must not contain "-->"')
const noticeBlock = `<!--\n${notices}\n-->`
for (const placeholder of ['/*__BUNDLE__*/', '/*__STYLE__*/', '<!--__NOTICES__-->']) {
  if (!shell.includes(placeholder)) throw new Error(`shell.html is missing the ${placeholder} placeholder`)
}

const common = {
  bundle: true,
  minify: true,
  legalComments: 'eof',
  write: false,
  target: 'es2022',
  logLevel: 'warning'
} as const

const [script, style] = await Promise.all([
  build({
    ...common,
    entryPoints: [resolve(root, 'src/offline/main.ts')],
    format: 'iife',
    platform: 'browser',
    define: { __BUILD_ID__: JSON.stringify(buildId) }
  }),
  build({
    ...common,
    entryPoints: [resolve(root, 'src/offline/style.css')]
  })
])

const bundled = script.outputFiles[0]?.text
const css = style.outputFiles[0]?.text
if (bundled == null) throw new Error('esbuild produced no script output')
if (css == null) throw new Error('esbuild produced no style output')

const html = shell
  .replace('/*__STYLE__*/', () => css)
  .replace('/*__BUNDLE__*/', () => bundled)
  .replace('<!--__NOTICES__-->', () => noticeBlock)
mkdirSync(dirname(outPath), { recursive: true })
writeFileSync(outPath, html, 'utf8')

const bytes = Buffer.byteLength(html, 'utf8')
const digest = createHash('sha256').update(html).digest('hex')

// `<hash>  <file>`: the exact format `sha256sum -c` checks. Shipped with the release asset.
const shaPath = `${outPath}.sha256`
writeFileSync(shaPath, `${digest}  ${basename(outPath)}\n`, 'utf8')

console.log(`✓ ${outPath.replace(root + '/', '')}`)
console.log(`  build   : ${buildId}`)
console.log(`  size    : ${(bytes / 1024).toFixed(1)} KB`)
console.log(`  sha256  : ${digest}`)
