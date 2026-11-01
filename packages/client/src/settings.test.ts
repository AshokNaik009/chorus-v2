import { describe, expect, it } from 'vitest'
import type { ClaudeModsStatus } from '@leap-chorus/protocol'
import { DEFAULT_CONFIG } from '@leap-chorus/core'
import { ScreenBuffer } from '@leap-chorus/tui'
import { paletteOf } from './chrome.js'
import { SettingsDialog, settingsArea } from './settings.js'

const status: ClaudeModsStatus = {
  workspaceId: 'workspace-a', enabled: false, health: 'disabled', detail: 'Off for this workspace.',
  claudeVersion: null,
  mods: [{ name: 'stack-viewer', version: '0.3.1' }, { name: 'prompt-cache-control', version: '0.1.0' }]
}

function dialog() {
  const settings = new SettingsDialog('dark')
  settings.section = 'integrations'
  settings.claudeMods = status
  settings.integrations = [{
    agent: 'claude', installed: false, installedVersion: null, availableVersion: 2,
    hookPath: '/test/hook', settingsPath: '/test/settings'
  }]
  return settings
}

describe('workspace Claude mods in Settings', () => {
  it('reserves a non-actionable loading row so asynchronous status cannot select the global hook installer', () => {
    const settings = dialog()
    settings.claudeMods = null
    settings.claudeModsWorkspaceId = 'workspace-a'
    expect(settings.handleKey('enter', undefined)).toEqual({ kind: 'none' })
    settings.handleKey('down', undefined)
    settings.claudeMods = status
    expect(settings.handleKey('enter', undefined)).toEqual({ kind: 'install-integration', agent: 'claude' })
  })

  it('requests a workspace-specific toggle without confusing the global hook installer', () => {
    const settings = dialog()
    expect(settings.handleKey('enter', undefined)).toEqual({
      kind: 'set-claude-mods', workspaceId: 'workspace-a', enabled: true
    })
    settings.handleKey('down', undefined)
    expect(settings.handleKey('enter', undefined)).toEqual({ kind: 'install-integration', agent: 'claude' })
    settings.handleKey('up', undefined)
    settings.claudeMods = { ...status, enabled: true, health: 'ready' }
    expect(settings.handleKey('enter', undefined)).toEqual({
      kind: 'set-claude-mods', workspaceId: 'workspace-a', enabled: false
    })
  })

  it('supports the same toggle with the mouse', () => {
    const settings = dialog()
    const area = settingsArea(100, 40)
    expect(settings.handleClick(area.x + 3, area.y + 4, area)).toMatchObject({
      kind: 'set-claude-mods', workspaceId: 'workspace-a'
    })
  })

  it('renders health, versions, restart guidance, and distinct hook labels', () => {
    const settings = dialog()
    const buffer = new ScreenBuffer(100, 40)
    settings.render(buffer, settingsArea(100, 40), paletteOf(DEFAULT_CONFIG))
    const text = buffer.chars.join('')
    expect(text).toContain('Claude mods (workspace): disabled')
    expect(text).toContain('claude hooks')
    expect(text).toContain('stack-viewer 0.3.1')
    expect(text).toContain('prompt-cache-control 0.1.0')
    expect(text).toContain('/stack and /cache')
  })
})
