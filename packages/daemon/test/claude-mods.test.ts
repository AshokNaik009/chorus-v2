import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterAll, afterEach, describe, expect, it } from 'vitest'
import type { PaneRecord } from '@leap-chorus/protocol'
import { CLAUDE_MOD_ENV, ClaudeMods } from '../src/integration/claude-mods.js'
import { sessionFilePath } from '../src/runtime.js'
import { DaemonServer } from '../src/socket.js'
import type { DaemonClient } from '../src/client.js'
import { cleanupDataRoots, connectTo, testPaths, waitUntil } from './harness.js'

let server: DaemonServer | null = null
let client: DaemonClient | null = null
afterEach(async () => {
  client?.close()
  client = null
  await server?.close('test')
  server = null
})
afterAll(cleanupDataRoots)

async function start(paths = testPaths(), version = '2.1.316') {
  server = await DaemonServer.start({
    paths, persistDebounceMs: 0,
    claudeMods: new ClaudeMods({ dataRoot: paths.dataRoot, version: () => version, policy: () => null })
  })
  ;({ client } = await connectTo(paths))
  return { server, client, paths }
}

const args = ['-e', `console.log('MODPATH=' + (process.env.${CLAUDE_MOD_ENV} || 'OFF')); setInterval(() => {}, 1000)`]

async function paneOutput(runtime: DaemonServer, pane: PaneRecord): Promise<string> {
  let output = ''
  await waitUntil(async () => {
    const session = runtime.sessions.get(pane.sessionId!)
    await session?.settle()
    output = session?.detectionScreen() ?? ''
    return output.includes('MODPATH=')
  }, 'pane never printed its plugin environment')
  return output
}

describe('Claude mods RPC and pane lifecycle', () => {
  it('requires explicit boolean consent for a real workspace', async () => {
    const { client, paths } = await start()
    await expect(client.call('claudeMods.status', {})).rejects.toThrow('workspace')
    await client.call('workspace.create', { cwd: paths.dataRoot })
    expect(await client.call('claudeMods.status', {})).toMatchObject({ enabled: false, health: 'disabled' })
    for (const enabled of [undefined, 'true', 1, null]) {
      await expect(client.call('claudeMods.set', { enabled } as never)).rejects.toThrow('enabled')
    }
    await expect(client.call('claudeMods.set', { workspaceId: 'missing', enabled: true })).rejects.toThrow('workspace')
    expect(existsSync(join(paths.dataRoot, 'claude-mods'))).toBe(false)
  })

  it('changes only new panes in the opted workspace and preserves existing sessions', async () => {
    const { server, client, paths } = await start()
    await client.call('workspace.create', { cwd: paths.dataRoot, command: process.execPath, args })
    const before = (await client.call('state.get', {})).state
    const workspaceId = before.activeWorkspaceId!
    const original = before.panes[0]!
    expect(await paneOutput(server, original)).toContain('MODPATH=OFF')
    const daemonEnv = process.env[CLAUDE_MOD_ENV]
    expect(await client.call('claudeMods.set', { workspaceId, enabled: true })).toMatchObject({
      enabled: true, health: 'ready'
    })
    expect((await client.call('state.get', {})).state.panes[0]?.sessionId).toBe(original.sessionId)
    await client.call('pane.split', { command: process.execPath, args, direction: 'right' })
    let state = (await client.call('state.get', {})).state
    const instrumented = state.panes.find((pane) => pane.paneId !== original.paneId)!
    const output = await paneOutput(server, instrumented)
    expect(output).toContain('claude-mods')
    expect(process.env[CLAUDE_MOD_ENV]).toBe(daemonEnv)

    await client.call('workspace.create', { cwd: paths.dataRoot, command: process.execPath, args })
    state = (await client.call('state.get', {})).state
    const other = state.panes.find((pane) => pane.paneId === state.focusedPaneId)!
    expect(await paneOutput(server, other)).toContain('MODPATH=OFF')
    expect(await client.call('claudeMods.status', {})).toMatchObject({ enabled: false })

    await client.call('workspace.focus', { workspaceId })
    await client.call('claudeMods.set', { workspaceId, enabled: false })
    await client.call('tab.create', { command: process.execPath, args })
    state = (await client.call('state.get', {})).state
    const disabled = state.panes.find((pane) => pane.paneId === state.focusedPaneId)!
    expect(await paneOutput(server, disabled)).toContain('MODPATH=OFF')
    expect(server.sessions.get(instrumented.sessionId!)?.alive).toBe(true)
  })

  it('persists consent and injects the pair before spawning restored panes', async () => {
    const { client: first, paths } = await start()
    await first.call('workspace.create', { cwd: paths.dataRoot, command: process.execPath, args })
    const workspaceId = (await first.call('state.get', {})).state.activeWorkspaceId!
    await first.call('claudeMods.set', { workspaceId, enabled: true })
    first.close()
    client = null
    await server!.close('restart test')
    server = null
    const saved = JSON.parse(readFileSync(sessionFilePath(paths.daemonDir), 'utf8'))
    expect(saved.workspaces[0].claudeMods).toBe(true)
    const { server: restored, client: second } = await start(paths)
    expect(await second.call('claudeMods.status', { workspaceId })).toMatchObject({ enabled: true, health: 'ready' })
    const pane = (await second.call('state.get', {})).state.panes[0]!
    expect(await paneOutput(restored, pane)).toContain('claude-mods')
  })

  it('keeps normal panes available when preflight cannot use the pair', async () => {
    const { server, client, paths } = await start(undefined, '2.1.286')
    await client.call('workspace.create', { cwd: paths.dataRoot, command: process.execPath, args })
    expect(await client.call('claudeMods.set', { enabled: true })).toMatchObject({ enabled: true, health: 'unavailable' })
    await client.call('tab.create', { command: process.execPath, args })
    const state = (await client.call('state.get', {})).state
    const pane = state.panes.find((entry) => entry.paneId === state.focusedPaneId)!
    expect(await paneOutput(server, pane)).toContain('MODPATH=OFF')
    expect(pane.exited).toBe(false)
  })
})
