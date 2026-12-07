import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it } from 'vitest'
import type { DaemonClient } from '@leap-chorus/daemon'
import { connectTo } from '../../daemon/test/harness.js'
import { PLAIN_UI_CONFIG, TuiHarness } from './harness.js'

let harness: TuiHarness | null = null
let client: DaemonClient | null = null
let home: string | null = null
afterEach(async () => {
  client?.close()
  client = null
  await harness?.stop()
  harness = null
  if (home !== null) rmSync(home, { recursive: true, force: true })
  home = null
})

it('asks for workspace consent before enabling the pair and never invokes the global hook installer', async () => {
  home = mkdtempSync(join(tmpdir(), 'chorus-consent-'))
  mkdirSync(join(home, '.claude'))
  const settingsPath = join(home, '.claude/settings.json')
  const original = '{"env":{"CHORUS_TEST":"preserve"}}\n'
  writeFileSync(settingsPath, original)
  harness = await TuiHarness.start({
    cols: 110, rows: 36, cwd: home, command: '/bin/bash', args: ['--norc', '--noprofile'],
    config: PLAIN_UI_CONFIG, env: { HOME: home, CLAUDE_CONFIG_DIR: join(home, '.claude') }
  })
  await harness.waitForReady()
  ;({ client } = await connectTo(harness.paths))
  harness.command('?')
  await harness.waitForText('settings')
  harness.write('\t\t\t\t')
  await harness.waitForText('Claude mods (workspace): disabled')
  harness.write('\r')
  await harness.waitForText('Enable both Claude mods')
  expect(await client.call('claudeMods.status', {})).toMatchObject({ enabled: false })
  harness.write('\u001b')
  await harness.waitForScreen((screen) => !screen.includes('Enable both Claude mods'), 'consent did not cancel')
  expect(await client.call('claudeMods.status', {})).toMatchObject({ enabled: false })

  harness.write('\r')
  await harness.waitForText('Enable both Claude mods')
  harness.write('\r')
  await harness.waitForScreen(
    (screen) => !screen.includes('Enable both Claude mods') &&
      /Claude mods \(workspace\): (ready|unavailable)/u.test(screen),
    'consent did not enable the pair'
  )
  expect(await client.call('claudeMods.status', {})).toMatchObject({ enabled: true })
  harness.write('\r')
  await harness.waitForText('Claude mods (workspace): disabled')
  expect(await client.call('claudeMods.status', {})).toMatchObject({ enabled: false })
  expect(readFileSync(settingsPath, 'utf8')).toBe(original)
})
