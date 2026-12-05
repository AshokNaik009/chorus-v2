#!/usr/bin/env node
/**
 * Phase 17 verification driver: the real, built TUI in a real PTY, herdr's default
 * keymap, a temp HOME / data root per check. Not a test suite (no assertions run in CI):
 * each check writes the rendered screen it judged to `phases/verify-17/<check>.txt`,
 * headed by PASS or FAIL and the exact thing it waited for, so a reader can open the
 * capture instead of taking the summary on trust.
 *
 *   pnpm build && node packages/client/scripts/verify-phase17.mjs [check-prefix…]
 */

import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import pty from 'node-pty'
import { PaneEmulator, resolveDaemonPaths, snapshotToText, spawnDetachedDaemon, probeDaemon, isProcessAlive } from '@leap-chorus/daemon'

const here = dirname(fileURLToPath(import.meta.url))
const CLIENT = join(here, '..', 'dist', 'main.js')
const OUT = join(here, '..', '..', '..', 'phases', 'verify-17')
mkdirSync(OUT, { recursive: true })

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

async function waitUntil(check, timeoutMs = 8000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await check()) return true
    await sleep(40)
  }
  return false
}

class Tui {
  static async start({ cols = 110, rows = 30, config = '', home } = {}) {
    const root = mkdtempSync(join(tmpdir(), 'v17-'))
    const homeDir = home ?? join(root, 'home')
    mkdirSync(homeDir, { recursive: true })
    const paths = resolveDaemonPaths({ dataRoot: root })
    const configPath = join(root, 'config.toml')
    // A plain non-login sh with PS1='$ ', so captures carry no host or user name.
    writeFileSync(configPath, `[terminal]\ndefault_shell = "/bin/sh"\nshell_mode = "non_login"\n${config}`)
    const env = {
      ...process.env,
      HOME: homeDir,
      XDG_CONFIG_HOME: join(homeDir, '.config'),
      LEAP_CHORUS_CONFIG: configPath,
      LEAP_CHORUS_DATA_DIR: root,
      TERM: 'xterm-256color',
      PS1: '$ ',
      SHELL: '/bin/bash',
      BASH_SILENCE_DEPRECATION_WARNING: '1'
    }
    const daemonPid = spawnDetachedDaemon({ paths, env })
    await waitUntil(async () => (await probeDaemon(paths)) !== null, 10000)
    const term = pty.spawn(process.execPath, [CLIENT, '--data-root', root, '--cwd', homeDir], { name: 'xterm-256color', cols, rows, cwd: homeDir, env })
    const emulator = new PaneEmulator({ cols, rows, scrollback: 200 })
    const tui = new Tui(term, emulator, root, homeDir, daemonPid, env, configPath)
    term.onData((chunk) => void emulator.write(chunk))
    await tui.waitFor((s) => s.includes('│'), 10000)
    await sleep(300)
    return tui
  }

  constructor(term, emulator, root, home, daemonPid, env, configPath) {
    Object.assign(this, { term, emulator, root, home, daemonPid, env, configPath })
  }

  write(data) {
    this.term.write(data)
  }

  /** Prefix (herdr's default ctrl+b) then a key. */
  prefix(key) {
    this.term.write(`\x02${key}`)
  }

  async screen() {
    await this.emulator.write(new Uint8Array(0))
    return snapshotToText(this.emulator.snapshot(0, 'active'))
  }

  /** The active screen's raw snapshot (styles included). */
  async snapshot() {
    await this.emulator.write(new Uint8Array(0))
    return this.emulator.snapshot(0, 'active')
  }

  async waitFor(predicate, timeoutMs = 6000) {
    let ok = false
    await waitUntil(async () => (ok = predicate(await this.screen())), timeoutMs)
    return ok
  }

  /** herdr's CLI against this daemon (`--compat herdr …`), stdout as text. */
  herdr(...args) {
    try {
      return execFileSync(process.execPath, [CLIENT, '--data-root', this.root, '--compat', 'herdr', ...args], { env: this.env, encoding: 'utf8', timeout: 15000 })
    } catch (error) {
      return `ERROR ${error.status}: ${error.stdout ?? ''}${error.stderr ?? ''}`
    }
  }

  async stop() {
    try {
      this.term.kill()
    } catch {}
    try {
      process.kill(this.daemonPid, 'SIGTERM')
    } catch {}
    await waitUntil(() => !isProcessAlive(this.daemonPid), 3000)
    if (isProcessAlive(this.daemonPid)) {
      try {
        process.kill(this.daemonPid, 'SIGKILL')
      } catch {}
    }
    this.emulator.dispose()
    rmSync(this.root, { recursive: true, force: true })
  }
}

const results = []

/**
 * One check: `run(tui, note)` returns `{ ok, expect }`. `note(text)` appends evidence
 * (CLI output, before/after values) to the capture.
 */
async function check(name, options, run) {
  const filter = process.argv.slice(2)
  if (filter.length > 0 && !filter.some((prefix) => name.startsWith(prefix))) return
  const notes = []
  let tui
  let outcome
  try {
    tui = await Tui.start(options)
    outcome = await run(tui, (text) => notes.push(String(text).trimEnd()))
  } catch (error) {
    outcome = { ok: false, expect: `threw: ${error?.stack ?? error}` }
  }
  const screen = tui === undefined ? '(no screen)' : await tui.screen()
  const head = `${outcome.ok ? 'PASS' : 'FAIL'} ${name}\nexpected: ${outcome.expect}\n`
  writeFileSync(join(OUT, `${name}.txt`), `${head}${notes.length > 0 ? `\n--- evidence ---\n${notes.join('\n')}\n` : ''}\n--- screen ---\n${screen}\n`)
  results.push({ name, ok: outcome.ok, expect: outcome.expect })
  process.stdout.write(`${outcome.ok ? 'PASS' : 'FAIL'}  ${name}  (${outcome.expect})\n`)
  if (tui !== undefined) await tui.stop()
}

const focusedWorkspaceNumber = (screen) => {
  const last = screen.trimEnd().split('\n').at(-1) ?? ''
  return /\[(\d+)\]/.exec(last)?.[1] ?? null
}

// ---- slice 1: navigate mode (workspace picker) and resize mode ---------------------

await check('17-1-navigate-mode', {}, async (tui, note) => {
  note(tui.herdr('workspace', 'create'))
  note(tui.herdr('workspace', 'create'))
  tui.herdr('workspace', 'focus', '1')
  await sleep(400)
  note(`before: focused workspace [${focusedWorkspaceNumber(await tui.screen())}]`)
  tui.prefix('w')
  const pill = await tui.waitFor((s) => s.includes(' NAVIGATE ') && s.includes('esc back  ↑/↓ workspace  tab pane'))
  note(`after C-b w: NAVIGATE bar shown = ${pill}`)
  tui.write('\x1b[B')
  await sleep(150)
  tui.write('\x1b[B')
  await sleep(150)
  note(`after ↓ ↓ (still navigate, nothing focused yet): [${focusedWorkspaceNumber(await tui.screen())}]`)
  const unchanged = (await tui.screen()).includes(' NAVIGATE ')
  tui.write('\r')
  const switched = await tui.waitFor((s) => focusedWorkspaceNumber(s) === '3' && !s.includes(' NAVIGATE '))
  note(`after Enter: focused workspace [${focusedWorkspaceNumber(await tui.screen())}]`)
  return { ok: pill && unchanged && switched, expect: "C-b w shows ' NAVIGATE ' + herdr's hint; ↓↓ Enter focuses workspace 3 and leaves the mode" }
})

await check('17-1-navigate-escape-and-digit', {}, async (tui, note) => {
  tui.herdr('workspace', 'create')
  tui.herdr('workspace', 'focus', '1')
  await sleep(300)
  tui.prefix('w')
  await tui.waitFor((s) => s.includes(' NAVIGATE '))
  tui.write('\x1b')
  const escaped = await tui.waitFor((s) => !s.includes(' NAVIGATE ') && focusedWorkspaceNumber(s) === '1')
  note(`Esc left navigate without switching: ${escaped}`)
  tui.prefix('w')
  await tui.waitFor((s) => s.includes(' NAVIGATE '))
  tui.write('2')
  const digit = await tui.waitFor((s) => !s.includes(' NAVIGATE ') && focusedWorkspaceNumber(s) === '2')
  note(`'2' switched to workspace 2: ${digit}`)
  return { ok: escaped && digit, expect: 'Esc cancels (stays on [1]); 2 switches to [2] and exits' }
})

await check('17-1-resize-mode', {}, async (tui, note) => {
  tui.prefix('v')
  await tui.waitFor((s) => (s.split('\n')[3]?.match(/│/g)?.length ?? 0) >= 4)
  await sleep(300)
  const splitColumn = (screen) => screen.split('\n')[1]?.indexOf('╮╭') ?? -1
  const before = splitColumn(await tui.screen())
  note(`split column before: ${before}`)
  tui.prefix('r')
  const pill = await tui.waitFor((s) => s.includes(' RESIZE ') && s.includes('h/l width  j/k height  esc done'))
  for (let i = 0; i < 3; i++) {
    tui.write('h')
    await sleep(200)
  }
  const still = (await tui.screen()).includes(' RESIZE ')
  tui.write('\x1b')
  const left = await tui.waitFor((s) => !s.includes(' RESIZE '))
  await sleep(300)
  const after = splitColumn(await tui.screen())
  note(`split column after h×3: ${after}`)
  const changed = before > 0 && after > 0 && after < before
  return { ok: pill && still && left && changed, expect: "C-b r shows ' RESIZE ' + herdr's hint; h×3 moves the split left; Esc leaves" }
})

// ---- summary ----------------------------------------------------------------------
const failed = results.filter((result) => !result.ok)
process.stdout.write(`\n${results.length - failed.length}/${results.length} passed; captures in ${OUT}\n`)
process.exit(failed.length > 0 ? 1 : 0)
