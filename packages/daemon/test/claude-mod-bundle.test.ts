import { createHash } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { buildApp } from '../../../scripts/build-app.mjs'
import { CLAUDE_MOD_COMMIT, ClaudeMods } from '../src/integration/claude-mods.js'

it('ships the exact reviewed sources and license in a relocatable, offline app bundle', async () => {
  const root = mkdtempSync(join(tmpdir(), 'chorus-mod-bundle-'))
  try {
    const out = await buildApp({ outDir: join(root, 'app') })
    const assets = join(out, 'assets/claude-mods')
    const manifest = JSON.parse(readFileSync(join(assets, 'manifest.json'), 'utf8')) as {
      commit: string; files: Record<string, string>
    }
    expect(manifest.commit).toBe(CLAUDE_MOD_COMMIT)
    expect(Object.keys(manifest.files)).toHaveLength(13)
    for (const [file, hash] of Object.entries(manifest.files)) {
      expect(createHash('sha256').update(readFileSync(join(assets, file))).digest('hex'), file).toBe(hash)
    }
    expect(readFileSync(join(assets, 'LICENSE'), 'utf8')).toContain('Permission is hereby granted')
    const mods = new ClaudeMods({
      dataRoot: join(root, 'data'), assets, version: () => '2.1.316', policy: () => null
    })
    expect(mods.status('workspace', true, root).health).toBe('ready')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
