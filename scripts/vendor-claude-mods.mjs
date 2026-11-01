#!/usr/bin/env node
import { createHash } from 'node:crypto'
import { mkdirSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const commit = 'd04b6a997e4e96bfe51fedb739b73344815b5927'
const repository = 'davila7/claude-code-templates'
const root = fileURLToPath(new URL('../assets/claude-mods/', import.meta.url))
const mods = [
  { name: 'stack-viewer', category: 'ui', version: '0.3.1', helper: 'stack', test: 'stack-viewer' },
  { name: 'prompt-cache-control', category: 'observability', version: '0.1.0', helper: 'cache', test: 'cache' }
]

async function download(path) {
  const response = await fetch(`https://raw.githubusercontent.com/${repository}/${commit}/${path}`)
  if (!response.ok) throw new Error(`${path}: HTTP ${response.status}`)
  return Buffer.from(await response.arrayBuffer())
}

const files = new Map([['LICENSE', await download('LICENSE')]])
for (const mod of mods) {
  for (const file of [
    '.claude-plugin/plugin.json', 'README.md', 'hooks/hooks.json',
    `hooks/${mod.name}.tsx`, `hooks/${mod.helper}.ts`, `tests/${mod.test}.test.tsx`
  ]) {
    files.set(`${mod.name}/${file}`, await download(`cli-tool/components/mods/${mod.category}/${mod.name}/${file}`))
  }
}

const hashes = {}
for (const [path, bytes] of files) {
  mkdirSync(dirname(join(root, path)), { recursive: true })
  writeFileSync(join(root, path), bytes)
  hashes[path] = createHash('sha256').update(bytes).digest('hex')
}
writeFileSync(join(root, 'manifest.json'), `${JSON.stringify({
  repository, commit, mods: mods.map(({ name, version }) => ({ name, version })), files: hashes
}, null, 2)}\n`)
console.log(`Vendored ${files.size} files from ${repository}@${commit}`)
