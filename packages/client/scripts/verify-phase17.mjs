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
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import pty from 'node-pty'
import { PaneEmulator, resolveDaemonPaths, snapshotToText, spawnDetachedDaemon, probeDaemon, isProcessAlive, herdrSocketPath } from '@leap-chorus/daemon'
import { createConnection } from 'node:net'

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

async function waitForFile(path, timeoutMs) {
  let text = null
  await waitUntil(async () => {
    try {
      text = readFileSync(path, 'utf8')
      return true
    } catch {
      return false
    }
  }, timeoutMs).catch(() => {})
  return text
}

class Tui {
  static async start({ cols = 110, rows = 30, config = '', home, env: extraEnv = {} } = {}) {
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
      BASH_SILENCE_DEPRECATION_WARNING: '1',
      // Stands in for open / xdg-open: appends the URL to a file instead of opening a browser.
      BROWSER: join(root, 'browser.sh'),
      ...extraEnv
    }
    writeFileSync(env.BROWSER, `#!/bin/sh\nprintf '%s' "$1" > '${join(root, 'browser.log')}'\n`, { mode: 0o755 })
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

  /** One request on herdr's socket (a JSON line each way), for methods the CLI has no command for. */
  herdrRaw(method, params = {}) {
    const path = herdrSocketPath(resolveDaemonPaths({ dataRoot: this.root }))
    return new Promise((resolve) => {
      const socket = createConnection(path)
      let data = ''
      socket.on('connect', () => socket.write(`${JSON.stringify({ id: 'verify', method, params })}\n`))
      socket.on('data', (chunk) => {
        data += chunk
        if (data.includes('\n')) {
          socket.end()
          resolve(data.trim())
        }
      })
      socket.on('error', (error) => resolve(`ERROR ${error.message}`))
    })
  }

  get browserLog() {
    return join(this.root, 'browser.log')
  }

  /** Whether every cell of row y in [x0, x1) carries the underline attribute. */
  async underlined(y, x0, x1) {
    const row = (await this.snapshot()).lines[y]
    let x = 0
    for (const run of row?.runs ?? []) {
      const end = x + run.width
      if (end > x0 && x < x1 && (run.attrs & 8) === 0) return false
      x = end
    }
    return x1 > x0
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

// ---- slice 2: key help and Go To -----------------------------------------------------

await check('17-2-key-help', {}, async (tui, note) => {
  tui.prefix('?')
  const open = await tui.waitFor((s) => s.includes('keybinds') && s.includes(' esc close ') && s.includes(' global') && s.includes('prefix mode'))
  note(`C-b ? opened herdr's key help: ${open}`)
  tui.write('/')
  await sleep(150)
  for (const c of 'resize') tui.write(c)
  const filtered = await tui.waitFor((s) => s.includes('resize mode') && s.includes('prefix+r') && !s.includes('prefix mode') && s.includes(' esc back '))
  note(`/resize filters to the resize rows (and hides 'prefix mode'): ${filtered}`)
  const screen = await tui.screen()
  tui.write('\x1b')
  await sleep(150)
  tui.write('\x1b')
  const closed = await tui.waitFor((s) => !s.includes(' esc close '))
  note(`Esc, Esc closed it: ${closed}`)
  note(`--- screen while filtered ---\n${screen}`)
  return { ok: open && filtered && closed, expect: "C-b ? shows 'keybinds' with herdr's groups; '/resize' leaves only resize rows; Esc Esc closes" }
})

await check('17-2-goto', {}, async (tui, note) => {
  tui.herdr('workspace', 'create')
  tui.herdr('pane', 'split', '--direction', 'right')
  tui.herdr('workspace', 'focus', '1')
  await sleep(400)
  note(`before: focused workspace [${focusedWorkspaceNumber(await tui.screen())}]`)
  tui.prefix('g')
  const open = await tui.waitFor((s) => s.includes(' Go to ') && s.includes('terminals') && s.includes('enter open · esc close'))
  const listing = await tui.screen()
  note(`C-b g opened Go to: ${open}`)
  tui.write('/')
  for (const c of 'w2:p1') tui.write(c)
  const filtered = await tui.waitFor((s) => s.includes('1 terminal') && s.includes('/ w2:p1'))
  note(`/w2:p1 filtered to one terminal: ${filtered}`)
  tui.write('\r')
  const focused = await tui.waitFor((s) => !s.includes(' Go to ') && focusedWorkspaceNumber(s) === '2')
  note(`Enter focused workspace [${focusedWorkspaceNumber(await tui.screen())}]`)
  note(tui.herdr('pane', 'current'))
  note(`--- screen at open ---\n${listing}`)
  return { ok: open && filtered && focused, expect: "C-b g lists panes under workspaces; '/w2:p1' leaves 1 terminal; Enter focuses it (workspace [2])" }
})

// ---- slice 3: copy mode -------------------------------------------------------------

const pbpaste = () => execFileSync('pbpaste', { encoding: 'utf8' })
const pbcopy = (text) => execFileSync('pbcopy', { input: text })

await check('17-3-copy-mode', {}, async (tui, note) => {
  const saved = pbpaste()
  try {
    pbcopy('before-copy-mode')
    tui.write('seq 1 300\r')
    await tui.waitFor((s) => s.includes('300'))
    await sleep(300)
    tui.prefix('[')
    const pill = await tui.waitFor((s) => s.includes(' COPY ') && s.includes('h/j/k/l w/b/e { } move') && s.includes('q/esc exit'))
    note(`C-b [ entered copy mode: ${pill}`)
    tui.write('/')
    for (const c of '150') tui.write(c)
    tui.write('\r')
    const found = await tui.waitFor((s) => s.includes('n/N repeat 1/1') && s.split('\n').some((line) => line.includes('150')))
    note(`/150 found 1/1 and scrolled it into view: ${found}`)
    const scrolled = await tui.screen()
    tui.write('V')
    const selecting = await tui.waitFor((s) => s.includes('v/space selecting') && s.includes('esc clear  q exit'))
    tui.write('j')
    await sleep(200)
    tui.write('y')
    const left = await tui.waitFor((s) => !s.includes(' COPY '))
    await sleep(300)
    const copied = pbpaste()
    note(`clipboard after V j y: ${JSON.stringify(copied)}`)
    const back = await tui.waitFor((s) => s.includes('300') && !s.split('\n').some((line) => /│150\s/.test(line)))
    note(`scroll restored to where copy mode was entered: ${back}`)
    note(`--- screen after /150 ---\n${scrolled}`)
    return { ok: pill && found && selecting && left && copied === '150\n151' && back, expect: "C-b [ shows ' COPY '; /150 → '1/1'; V j y copies \"150\\n151\" (pbpaste); scroll returns to the bottom" }
  } finally {
    pbcopy(saved)
  }
})

// ---- slice 4: toasts ----------------------------------------------------------------

await check('17-4-notification-toast', { config: '[ui.toast]\ndelivery = "herdr"\n' }, async (tui, note) => {
  note(tui.herdr('notification', 'show', 'build done', '--body', 'all green', '--position', 'top-right'))
  const card = await tui.waitFor((s) => s.includes('● build done') && s.includes('all green'))
  const screen = await tui.screen()
  const topRight = screen.split('\n').slice(0, 4).some((line) => line.trimEnd().endsWith('┐') && line.includes('┌'))
  note(`card '● build done / all green' shown: ${card}; drawn in the top-right corner: ${topRight}`)
  const gone = await tui.waitFor((s) => !s.includes('● build done'), 8000)
  note(`card gone after herdr's 5 s: ${gone}`)
  note(`--- screen with the card ---\n${screen}`)
  return { ok: card && topRight && gone, expect: "herdr notification show draws '● build done' + body top-right (its --position); it expires after 5 s" }
})

await check('17-4-attention-toast-and-open-target', { config: '[ui.toast]\ndelivery = "herdr"\ndelay_seconds = 0\n' }, async (tui, note) => {
  note(tui.herdr('tab', 'create'))
  await sleep(300)
  const panes = tui.herdr('pane', 'list')
  note(panes)
  tui.herdr('tab', 'focus', 'w1:t2')
  await sleep(300)
  // Detection sees only a shell in w1:p1 and turns a reported state back to done within
  // about a second, so the report is repeated until the TUI has seen the transition.
  let card = false
  for (let i = 0; i < 10 && !card; i++) {
    tui.herdr('pane', 'report-agent', 'w1:p1', '--agent', 'claude', '--state', 'working', '--source', 'verify')
    tui.herdr('pane', 'report-agent', 'w1:p1', '--agent', 'claude', '--state', 'blocked', '--source', 'verify')
    card = await tui.waitFor((s) => s.includes('claude needs attention'), 800)
  }
  note(`'claude needs attention' card for a pane in another tab: ${card}`)
  const screen = await tui.screen()
  tui.prefix('o')
  await sleep(500)
  const focused = tui.herdr('pane', 'current')
  note(`after C-b o: ${focused}`)
  const gone = !(await tui.screen()).includes('claude needs attention')
  note(`--- screen with the card ---\n${screen}`)
  return { ok: card && focused.includes('"pane_id":"w1:p1"') && gone, expect: "a blocked agent in a background tab shows 'claude needs attention'; C-b o focuses w1:p1 and removes the card" }
})

await check('17-4-clipboard-toast', {}, async (tui, note) => {
  const saved = pbpaste()
  try {
    tui.write('echo toast-me\r')
    await tui.waitFor((s) => s.includes('toast-me'))
    tui.prefix('[')
    await tui.waitFor((s) => s.includes(' COPY '))
    tui.write('/')
    for (const c of 'toast-me') tui.write(c)
    tui.write('\r')
    await sleep(300)
    tui.write('y')
    const toast = await tui.waitFor((s) => s.includes('● copied to clipboard'))
    const screen = await tui.screen()
    note(`clipboard: ${JSON.stringify(pbpaste())}`)
    const gone = await tui.waitFor((s) => !s.includes('● copied to clipboard'), 4000)
    note(`toast shown: ${toast}; gone after 2 s: ${gone}`)
    note(`--- screen with the toast ---\n${screen}`)
    return { ok: toast && gone && pbpaste() === 'toast-me', expect: "copy mode y (copying the current match) shows '● copied to clipboard' for 2 s" }
  } finally {
    pbcopy(saved)
  }
})

// ---- slice 5: scrollbars and mouse selection -----------------------------------------

/** SGR mouse report (1-based on the wire; these take 0-based screen cells). */
const press = (x, y) => `\x1b[<0;${x + 1};${y + 1}M`
const drag = (x, y) => `\x1b[<32;${x + 1};${y + 1}M`
const release = (x, y) => `\x1b[<0;${x + 1};${y + 1}m`
/** Where on screen a text first appears: [col, row]. */
const locate = (screen, text) => {
  const lines = screen.split('\n')
  for (let y = 0; y < lines.length; y++) {
    const x = lines[y].indexOf(text)
    if (x >= 0) return [x, y]
  }
  return null
}

await check('17-5-scrollbar', {}, async (tui, note) => {
  tui.write('seq 1 300\r')
  await tui.waitFor((s) => s.includes('300'))
  await sleep(400)
  const before = await tui.screen()
  const gutter = before.split('\n').map((line) => line.lastIndexOf('▐')).find((x) => x > 0)
  note(`thumb '▐' drawn in the gutter: column ${gutter}`)
  const trackRows = before.split('\n').map((line, y) => (line.includes('▕') || line.includes('▐') ? y : -1)).filter((y) => y >= 0)
  note(`track rows: ${trackRows[0]}..${trackRows.at(-1)}`)
  tui.write(press(gutter, trackRows[0]))
  tui.write(release(gutter, trackRows[0]))
  const top = await tui.waitFor((s) => /│1\s/.test(s) || s.includes('seq 1 300'))
  note(`click at the top of the track scrolled to the start of history: ${top}`)
  const scrolled = await tui.screen()
  note(`--- before ---\n${before}\n--- after the click ---\n${scrolled}`)
  return { ok: gutter !== undefined && top, expect: "a pane with history draws herdr's ▕/▐ scrollbar in a reserved column; clicking the track top jumps to the start" }
})

await check('17-5-drag-select-copies', {}, async (tui, note) => {
  const saved = pbpaste()
  try {
    tui.write('echo alpha-bravo-charlie\r')
    await tui.waitFor((s) => (s.match(/alpha-bravo-charlie/g) ?? []).length >= 2)
    const screen = await tui.screen()
    const lines = screen.split('\n')
    const y = lines.findIndex((line, i) => i > 0 && /│alpha-bravo-charlie/.test(line))
    const x = lines[y].indexOf('alpha')
    note(`output line at row ${y}, column ${x}`)
    tui.write(press(x, y))
    await sleep(80)
    tui.write(drag(x + 5, y))
    await sleep(80)
    tui.write(drag(x + 10, y))
    await sleep(80)
    tui.write(release(x + 10, y))
    const toast = await tui.waitFor((s) => s.includes('● copied to clipboard'), 3000)
    await sleep(200)
    const copied = pbpaste()
    note(`clipboard after dragging 11 cells: ${JSON.stringify(copied)}; toast: ${toast}`)
    return { ok: copied === 'alpha-bravo' && toast, expect: "dragging over 'alpha-bravo' copies it (copy_on_select default) and shows the clipboard toast" }
  } finally {
    pbcopy(saved)
  }
})

await check('17-5-double-click-word', {}, async (tui, note) => {
  const saved = pbpaste()
  try {
    tui.write('echo see https://example.com/a_b, ok\r')
    await tui.waitFor((s) => /│see https/.test(s))
    const lines = (await tui.screen()).split('\n')
    const y = lines.findIndex((line) => /│see https/.test(line))
    const x = lines[y].indexOf('example')
    tui.write(press(x, y) + release(x, y))
    await sleep(60)
    tui.write(press(x, y) + release(x, y))
    await tui.waitFor((s) => s.includes('● copied to clipboard'), 3000)
    await sleep(200)
    const copied = pbpaste()
    note(`clipboard after double-clicking inside the URL: ${JSON.stringify(copied)}`)
    return { ok: copied === 'https://example.com/a_b', expect: "double-click inside a URL selects the URL without the trailing comma (herdr's word_bounds_at_column) and copies it" }
  } finally {
    pbcopy(saved)
  }
})

await check('17-5-copy-on-select-off', { config: '[ui]\ncopy_on_select = false\n' }, async (tui, note) => {
  const saved = pbpaste()
  try {
    pbcopy('untouched')
    tui.write('echo keep-me-here\r')
    await tui.waitFor((s) => /│keep-me-here/.test(s))
    const lines = (await tui.screen()).split('\n')
    const y = lines.findIndex((line) => /│keep-me-here/.test(line))
    const x = lines[y].indexOf('keep')
    tui.write(press(x, y))
    await sleep(60)
    tui.write(drag(x + 6, y))
    await sleep(60)
    tui.write(release(x + 6, y))
    await sleep(400)
    const notCopied = pbpaste() === 'untouched'
    tui.write('\x03')
    await sleep(500)
    const copied = pbpaste()
    note(`not copied on release: ${notCopied}; after Ctrl+C: ${JSON.stringify(copied)}`)
    return { ok: notCopied && copied === 'keep-me', expect: 'with copy_on_select = false the release copies nothing; Ctrl+C then copies the selection' }
  } finally {
    pbcopy(saved)
  }
})

await check('17-5-ctrl-click-link', {}, async (tui, note) => {
  tui.write('echo visit https://example.com/docs now\r')
  await tui.waitFor((s) => /│visit https/.test(s))
  const lines = (await tui.screen()).split('\n')
  const y = lines.findIndex((line) => /│visit https/.test(line))
  const x = lines[y].indexOf('example')
  // Ctrl is bit 16 in an SGR report; 35+16 = motion with no button, Ctrl held.
  tui.write(`\x1b[<51;${x + 1};${y + 1}M`)
  await sleep(400)
  const underlined = await tui.underlined(y, lines[y].indexOf('https'), lines[y].indexOf(' now'))
  tui.write(`\x1b[<16;${x + 1};${y + 1}M\x1b[<16;${x + 1};${y + 1}m`)
  const opened = await waitForFile(tui.browserLog, 3000)
  note(`Ctrl+hover underlines the URL cells: ${underlined}; Ctrl+click ran $BROWSER with: ${JSON.stringify(opened)}`)
  return { ok: underlined && opened === 'https://example.com/docs', expect: 'Ctrl+hover underlines the link; Ctrl+click opens https://example.com/docs ($BROWSER stands in for open/xdg-open)' }
})

// ---- slice 6: worktree dialogs -------------------------------------------------------

await check('17-6-worktree-dialogs', {}, async (tui, note) => {
  // A fresh daemon whose workspace sits in a real git repo.
  await tui.stop()
  const base = mkdtempSync(join(tmpdir(), 'v17wt-'))
  const repo = join(base, 'demo')
  mkdirSync(repo)
  const git = (...args) => execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8', env: { ...process.env, GIT_AUTHOR_NAME: 'v', GIT_AUTHOR_EMAIL: 'v@example.invalid', GIT_COMMITTER_NAME: 'v', GIT_COMMITTER_EMAIL: 'v@example.invalid' } })
  git('init', '-q', '-b', 'main')
  writeFileSync(join(repo, 'README'), 'demo\n')
  git('add', '.')
  git('commit', '-qm', 'init')
  const t = await Tui.start({ home: repo, config: `[worktrees]\ndirectory = "${join(base, 'wt')}"\n` })
  try {
    t.prefix('G')
    const opened = await t.waitFor((s) => s.includes('new worktree') && s.includes('↵ create and open'))
    const dialog = await t.screen()
    note(`C-b G opens 'new worktree' with herdr's buttons: ${opened}`)
    // Replace the generated branch with our own.
    for (let i = 0; i < 40; i++) t.write('\x7f')
    for (const c of 'feature/demo') t.write(c)
    // The preview line is truncated in herdr's 68-column box; git's own list checks the full path below.
    const preview = await t.waitFor((s) => s.includes('│ feature/demo') && s.includes('v17wt-'))
    note(`checkout preview follows the branch (…/demo/feature-demo): ${preview}`)
    const typed = await t.screen()
    t.write('\r')
    const created = await t.waitFor((s) => !s.includes('new worktree'), 10000)
    await sleep(800)
    const worktrees = git('worktree', 'list')
    note(`git worktree list:\n${worktrees}`)
    const current = t.herdr('workspace', 'list')
    const linked = current.includes('"is_linked_worktree":true') && current.includes('feature-demo')
    note(`a linked worktree workspace exists: ${linked}`)
    const after = await t.screen()
    note(`--- the dialog ---\n${dialog}\n--- after typing the branch ---\n${typed}\n--- after creating ---\n${after}`)
    return { ok: opened && preview && created && worktrees.includes(`${join(base, 'wt')}/demo/feature-demo`.replace(/^\/var\//u, '/private/var/')) && linked, expect: "C-b G shows herdr's new-worktree dialog; Enter creates feature/demo as a linked worktree workspace" }
  } finally {
    await t.stop()
    rmSync(base, { recursive: true, force: true })
  }
})

await check('17-6-worktree-remove', {}, async (tui, note) => {
  await tui.stop()
  const base = mkdtempSync(join(tmpdir(), 'v17wr-'))
  const repo = join(base, 'demo')
  mkdirSync(repo)
  const git = (...args) => execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8', env: { ...process.env, GIT_AUTHOR_NAME: 'v', GIT_AUTHOR_EMAIL: 'v@example.invalid', GIT_COMMITTER_NAME: 'v', GIT_COMMITTER_EMAIL: 'v@example.invalid' } })
  git('init', '-q', '-b', 'main')
  writeFileSync(join(repo, 'README'), 'demo\n')
  git('add', '.')
  git('commit', '-qm', 'init')
  const t = await Tui.start({ home: repo, config: `[worktrees]\ndirectory = "${join(base, 'wt')}"\n[keys]\nremove_worktree = "prefix+shift+x"\nopen_worktree = "prefix+shift+o"\n` })
  try {
    note(t.herdr('worktree', 'create', '--workspace', 'w1', '--branch', 'feat/x', '--no-focus').slice(0, 200))
    await sleep(500)
    t.prefix('O')
    const openDialog = await t.waitFor((s) => s.includes('open worktree') && s.includes('2 checkouts'))
    const openScreen = await t.screen()
    note(`C-b O (open_worktree) lists both checkouts: ${openDialog}`)
    t.write('\x1b')
    await sleep(300)
    const list = JSON.parse(t.herdr('workspace', 'list')).result.workspaces
    const child = list.find((w) => w.worktree?.is_linked_worktree)
    note(`linked workspace: ${child?.workspace_id}`)
    const grouped = (await t.screen()).match(/[├└]─/u) !== null
    note(`sidebar draws the checkout under its parent (├─/└─): ${grouped}`)
    t.herdr('workspace', 'focus', child.workspace_id)
    await sleep(400)
    t.prefix('X')
    const removeDialog = await t.waitFor((s) => s.includes('delete worktree checkout?') && s.includes('↵ remove'))
    const removeScreen = await t.screen()
    note(`C-b X (remove_worktree) shows herdr's confirm: ${removeDialog}`)
    t.write('\r')
    await t.waitFor((s) => !s.includes('delete worktree checkout?'), 10000)
    await sleep(500)
    const gone = !git('worktree', 'list').includes('feat-x')
    note(`checkout removed from git: ${gone}`)
    note(`--- open dialog ---\n${openScreen}\n--- remove dialog ---\n${removeScreen}`)
    return { ok: openDialog && grouped && removeDialog && gone, expect: 'open_worktree lists the checkouts; the sidebar groups the checkout under its repo; remove_worktree confirms and removes it' }
  } finally {
    await t.stop()
    rmSync(base, { recursive: true, force: true })
  }
})

// ---- slice 9: every feature has something to click ----------------------------------

/** Where `text` first appears on screen: { x, y } or null. */
const locateAt = (screen, text) => {
  const lines = screen.split('\n')
  for (let y = 0; y < lines.length; y++) {
    const x = lines[y].indexOf(text)
    if (x >= 0) return { x, y }
  }
  return null
}
const click = (tui, at) => tui.write(press(at.x, at.y) + release(at.x, at.y))
const rightClick = (tui, at) => tui.write(`\x1b[<2;${at.x + 1};${at.y + 1}M\x1b[<2;${at.x + 1};${at.y + 1}m`)

await check('17-9-find-button', {}, async (tui, note) => {
  const at = locateAt(await tui.screen(), '⌕ find')
  note(`'⌕ find' drawn at ${JSON.stringify(at)}`)
  if (at === null) return { ok: false, expect: "'⌕ find' on the sidebar header" }
  click(tui, at)
  const open = await tui.waitFor((s) => s.includes(' Go to '))
  return { ok: open, expect: "clicking '⌕ find' in the sidebar header opens Go To (no keys)" }
})

await check('17-9-keys-button', {}, async (tui, note) => {
  const at = locateAt(await tui.screen(), '? keys')
  note(`'? keys' drawn at ${JSON.stringify(at)}`)
  if (at === null) return { ok: false, expect: "'? keys' on the status bar" }
  click(tui, at)
  const open = await tui.waitFor((s) => s.includes('keybinds'))
  return { ok: open, expect: "clicking '? keys' on the status bar opens key help" }
})

await check('17-9-pane-search-icon', {}, async (tui, note) => {
  tui.write('seq 1 60\r')
  await tui.waitFor((s) => s.includes('60'))
  const at = locateAt(await tui.screen(), '⌕')
  // The sidebar's `⌕ find` comes first on row 0; the pane's icon is on the pane's top border.
  const lines = (await tui.screen()).split('\n')
  let icon = null
  for (let y = 0; y < lines.length && icon === null; y++) {
    const x = lines[y].indexOf('⌕ ◨')
    if (x >= 0) icon = { x, y }
  }
  note(`pane title icons at ${JSON.stringify(icon)} (first ⌕ anywhere: ${JSON.stringify(at)})`)
  if (icon === null) return { ok: false, expect: '⌕ beside ◨ ⬓ ✕ on the pane title bar' }
  click(tui, icon)
  const prompt = await tui.waitFor((s) => s.includes(' COPY ') && s.includes('enter search'))
  note(`COPY with the / prompt open: ${prompt}`)
  tui.write('42\r')
  const found = await tui.waitFor((s) => s.includes('1/1'))
  note(`typed 42 + Enter → match counter 1/1: ${found}`)
  const pill = locateAt(await tui.screen(), ' COPY ')
  click(tui, pill)
  const left = await tui.waitFor((s) => !s.includes(' COPY '))
  note(`click on the COPY pill leaves copy mode: ${left}`)
  return { ok: prompt && found && left, expect: 'clicking ⌕ on the pane title opens copy mode with the / prompt; 42 finds 1/1; clicking the COPY pill exits' }
})

await check('17-9-menu-and-right-click', {}, async (tui, note) => {
  const menu = locateAt(await tui.screen(), 'menu')
  click(tui, menu)
  const shown = await tui.waitFor((s) => s.includes('find a pane…') && s.includes('new worktree…') && s.includes('search scrollback…'))
  const menuScreen = await tui.screen()
  note(`sidebar 'menu' lists every feature with its key: ${shown}`)
  const item = locateAt(menuScreen, 'find a pane…')
  click(tui, item)
  const goto = await tui.waitFor((s) => s.includes(' Go to '))
  note(`'find a pane…' opens Go To: ${goto}`)
  tui.write('\x1b')
  await sleep(300)
  const row = locateAt(await tui.screen(), '1 ')
  const ws = (await tui.screen()).split('\n').findIndex((line, y) => y > 0 && /^.{0,4}1\s/.test(line))
  rightClick(tui, { x: 4, y: ws })
  const ctx = await tui.waitFor((s) => s.includes('New worktree…') && s.includes('Remove worktree'))
  note(`right-click on workspace row ${ws} shows worktree items: ${ctx} (${JSON.stringify(row)})`)
  const nw = locateAt(await tui.screen(), 'New worktree…')
  note(`'New worktree…' at ${JSON.stringify(nw)}`)
  if (nw !== null) click(tui, nw)
  const closed = await tui.waitFor((s) => !s.includes('Remove worktree'), 4000)
  await sleep(500)
  const after = await tui.screen()
  const guard = closed && after.split('\n').at(-1).includes('require a workspace inside a Git work tree')
  note(`after clicking 'New worktree…' the menu closed (${closed}) and the worktree flow answered: ${guard}\n${after}`)
  note(`--- menu ---\n${menuScreen}`)
  return { ok: shown && goto && ctx && guard, expect: "sidebar 'menu' lists find/search/keys/resize/worktrees with keys; right-click on a workspace offers New/Open/Remove worktree" }
})

// ---- toasts in the settings dialog (user request: choose delivery where themes are) --

await check('17-settings-toasts', {}, async (tui, note) => {
  tui.prefix('s')
  await tui.waitFor((s) => s.includes(' toasts '))
  const tab = locateAt(await tui.screen(), ' toasts ')
  click(tui, tab)
  const listed = await tui.waitFor((s) => s.includes('(•) off') && s.includes('( ) in-app card'))
  const before = await tui.screen()
  note(`toasts tab lists the four deliveries with off in force: ${listed}`)
  const row = locateAt(before, '( ) in-app card')
  click(tui, row)
  const chosen = await tui.waitFor((s) => s.includes('(•) in-app card') && s.includes('( ) off'))
  const file = readFileSync(tui.configPath, 'utf8')
  const written = /\[ui\.toast\]\ndelivery = "herdr"/.test(file)
  note(`clicking 'in-app card' marks it (${chosen}); config file now:\n${file}`)
  tui.write('\x1b')
  await sleep(300)
  note(tui.herdr('notification', 'show', 'build done', '--body', 'all green'))
  const card = await tui.waitFor((s) => s.includes('● build done'))
  note(`a notification now draws the in-app card: ${card}`)
  note(`--- dialog before ---\n${before}`)
  return { ok: listed && chosen && written && card, expect: "settings → toasts: clicking 'in-app card' writes [ui.toast] delivery = \"herdr\" and cards then show" }
})

// ---- slice 10: keys.preset = "simple" ------------------------------------------------

const SIMPLE = '[keys]\npreset = "simple"\n'

await check('17-10-simple-direct-keys', { config: SIMPLE }, async (tui, note) => {
  // Legacy encodings, as a terminal with Option-as-Meta sends them: ESC + the key.
  tui.write('\x1b\x12')
  const resize = await tui.waitFor((s) => s.includes(' RESIZE '))
  note(`ctrl+alt+r → RESIZE: ${resize}`)
  tui.write('\x1b')
  await tui.waitFor((s) => !s.includes(' RESIZE '))
  tui.write('\x1b\x07')
  const goto = await tui.waitFor((s) => s.includes(' Go to '))
  note(`ctrl+alt+g → Go To: ${goto}`)
  tui.write('\x1b')
  await tui.waitFor((s) => !s.includes(' Go to '))
  tui.write('\x1b\x17')
  const navigate = await tui.waitFor((s) => s.includes(' NAVIGATE '))
  note(`ctrl+alt+w → NAVIGATE: ${navigate}`)
  tui.write('\x1b')
  await tui.waitFor((s) => !s.includes(' NAVIGATE '))
  tui.write('\x1b\x03')
  const copy = await tui.waitFor((s) => s.includes(' COPY '))
  note(`ctrl+alt+c → COPY: ${copy}`)
  tui.write('q')
  await tui.waitFor((s) => !s.includes(' COPY '))
  note(tui.herdr('tab', 'create'))
  tui.herdr('tab', 'focus', 'w1:t2')
  await sleep(400)
  const before = tui.herdr('pane', 'current')
  tui.write('\x1b1')
  await sleep(600)
  const after = tui.herdr('pane', 'current')
  const tabOne = /w1:t1\b|"tab_id":"w1:t1"/.test(after) && !/w1:t1\b|"tab_id":"w1:t1"/.test(before)
  note(`before alt+1: ${before.trim()}\nafter alt+1:  ${after.trim()}`)
  return { ok: resize && goto && navigate && copy && tabOne, expect: 'simple preset: ctrl+alt+r/g/w/c open RESIZE / Go To / NAVIGATE / COPY with no prefix; alt+1 focuses tab 1' }
})

await check('17-10-herdr-preset-untouched', {}, async (tui, note) => {
  tui.write('\x1b\x12')
  await sleep(800)
  const screen = await tui.screen()
  note(`ctrl+alt+r under the default preset shows RESIZE: ${screen.includes(' RESIZE ')}`)
  return { ok: !screen.includes(' RESIZE '), expect: 'the default (herdr) preset binds no ctrl+alt+r: it goes to the pane' }
})

await check('17-10-option-hint', { config: SIMPLE }, async (tui, note) => {
  tui.write('®')
  const hint = await tui.waitFor((s) => s.includes('Option+R typed ®'))
  const line = (await tui.screen()).split('\n').at(-1)
  note(`TERM_PROGRAM=${process.env.TERM_PROGRAM ?? '(unset)'}; status line: ${line}`)
  tui.write('¡')
  await sleep(400)
  return { ok: hint, expect: "an Option-composed ® (Option+R without Option-as-Meta) explains where to turn it on" }
})

await check('17-10-agent-notice', { config: SIMPLE }, async (tui, note) => {
  tui.herdr('pane', 'report-agent', 'w1:p1', '--agent', 'claude', '--state', 'working', '--source', 'verify')
  const notice = await tui.waitFor((s) => s.includes('Alt+1..9 skip this pane · see ? keys'))
  note(`status line: ${(await tui.screen()).split('\n').at(-1)}`)
  tui.prefix('?')
  await tui.waitFor((s) => s.includes('keybinds'))
  tui.write('/')
  for (const c of 'ctrl+alt+r') tui.write(c)
  const listed = await tui.waitFor((s) => s.includes('prefix+r / ctrl+alt+r'))
  const filtered = await tui.screen()
  for (let i = 0; i < 10; i += 1) tui.write('\x7f')
  for (const c of 'give one') tui.write(c)
  const release = await tui.waitFor((s) => s.includes('under [keys.direct-bindings]: give one back'))
  note(`key help filtered by ctrl+alt+r shows 'prefix+r / ctrl+alt+r': ${listed}; 'give one' finds the release line: ${release}`)
  note(`--- key help, filter ctrl+alt+r ---\n${filtered}`)
  const help = listed && release
  return { ok: notice && help, expect: 'focusing an agent pane under the simple preset lists the one-press keys and how to release one' }
})

await check('17-10-release-one', { config: `${SIMPLE}\n[keys.direct-bindings]\n"C-A-r" = ""\n` }, async (tui, note) => {
  tui.write('\x1b\x12')
  await sleep(800)
  const resize = (await tui.screen()).includes(' RESIZE ')
  tui.write('\x1b\x07')
  const goto = await tui.waitFor((s) => s.includes(' Go to '))
  note(`released ctrl+alt+r opens RESIZE: ${resize}; ctrl+alt+g still opens Go To: ${goto}`)
  return { ok: !resize && goto, expect: '[keys.direct-bindings] "C-A-r" = "" gives ctrl+alt+r back to the pane; the others stay' }
})

// ---- slice 11: Settings → shortcuts ------------------------------------------------

await check('17-11-shortcuts-page', {}, async (tui, note) => {
  tui.prefix('s')
  await tui.waitFor((s) => s.includes(' shortcuts ') && s.includes('goto'))
  const row = locateAt(await tui.screen(), 'goto ')
  click(tui, row)
  const asking = await tui.waitFor((s) => s.includes('goto: press the new keys'))
  note(`clicking 'goto' asks for keys: ${asking}`)
  tui.write('\x02')
  await tui.waitFor((s) => s.includes('goto: Ctrl+B, then the key'))
  tui.write('c')
  const clash = await tui.waitFor((s) => s.includes('goto → prefix+c') && s.includes('takes prefix+c from new tab'))
  const clashScreen = await tui.screen()
  note(`Ctrl+B c shows the clash before saving: ${clash}`)
  tui.write('\x1b')
  await tui.waitFor((s) => !s.includes('goto → prefix+c'))
  click(tui, locateAt(await tui.screen(), 'goto '))
  await tui.waitFor((s) => s.includes('goto: press the new keys'))
  tui.write('t')
  const clean = await tui.waitFor((s) => s.includes('goto → prefix+t') && s.includes('no clashes'))
  tui.write('\r')
  const saved = await tui.waitFor((s) => /goto\s+prefix\+t\s+↺/.test(s))
  const file = readFileSync(tui.configPath, 'utf8')
  const written = /\[keys\]\ngoto = "prefix\+t"/.test(file)
  note(`a plain t is read as prefix+t (${clean}); saved, row shows 'prefix+t ↺' (${saved}); config:\n${file}`)
  const savedScreen = await tui.screen()
  tui.write('\x1b')
  await sleep(300)
  tui.prefix('t')
  const opens = await tui.waitFor((s) => s.includes(' Go to '))
  note(`C-b t now opens Go To: ${opens}`)
  tui.write('\x1b')
  await sleep(300)
  tui.prefix('s')
  await tui.waitFor((s) => s.includes('goto'))
  const reset = locateAt(await tui.screen(), '↺')
  click(tui, reset)
  const back = await tui.waitFor((s) => /goto\s+prefix\+g\s/.test(s) && !s.includes('↺'))
  const after = readFileSync(tui.configPath, 'utf8')
  note(`clicking ↺ restores prefix+g (${back}); goto line gone from the file: ${!/goto =/.test(after)}`)
  note(`--- clash ---\n${clashScreen}`)
  note(`--- saved ---\n${savedScreen}`)
  return {
    ok: asking && clash && clean && saved && written && opens && back && !/goto =/.test(after),
    expect: "Settings → shortcuts: click goto, Ctrl+B c shows 'takes prefix+c from new tab'; t saves goto = \"prefix+t\", C-b t opens Go To; ↺ resets to prefix+g"
  }
})

// ---- slice 6 leftover: drag sidebar rows ---------------------------------------------

const labelsInOrder = (tui) => {
  const out = tui.herdr('workspace', 'list')
  try {
    const list = JSON.parse(out).result.workspaces
    return [...list].sort((a, b) => a.number - b.number).map((w) => w.label)
  } catch {
    return out
  }
}
/** Press at `from`, drag through rows to `to`, release there. */
const dragRow = async (tui, from, toRow) => {
  tui.write(press(from.x, from.y))
  const step = toRow < from.y ? -1 : 1
  for (let y = from.y + step; y !== toRow + step; y += step) {
    tui.write(drag(from.x, y))
    await sleep(40)
  }
}

await check('17-6-drag-workspace-row', {}, async (tui, note) => {
  tui.herdr('workspace', 'create', '--label', 'beta')
  tui.herdr('workspace', 'create', '--label', 'gamma')
  tui.herdr('workspace', 'rename', '1', 'alpha')
  await tui.waitFor((s) => s.includes('gamma') && s.includes('alpha'))
  const before = labelsInOrder(tui)
  const from = locateAt(await tui.screen(), 'gamma')
  const to = locateAt(await tui.screen(), 'alpha')
  await dragRow(tui, from, to.y)
  const line = await tui.waitFor((s) => s.split('\n')[to.y - 1]?.includes('───'))
  const lineScreen = await tui.screen()
  tui.write(release(from.x, to.y))
  await sleep(600)
  const after = labelsInOrder(tui)
  note(`order before: ${JSON.stringify(before)}; after dragging gamma onto alpha: ${JSON.stringify(after)}; drop line drawn above alpha: ${line}`)
  note(`--- mid-drag ---\n${lineScreen}`)
  return { ok: line && JSON.stringify(after) === JSON.stringify(['gamma', 'alpha', 'beta']), expect: 'dragging the gamma row above alpha shows an accent ─ drop line and reorders to gamma, alpha, beta (workspace.move)' }
})

await check('17-6-drag-worktree-group', {}, async (tui, note) => {
  await tui.stop()
  const base = mkdtempSync(join(tmpdir(), 'v17wt-'))
  const repo = join(base, 'demo')
  mkdirSync(repo)
  const git = (...args) => execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8', env: { ...process.env, GIT_AUTHOR_NAME: 'v', GIT_AUTHOR_EMAIL: 'v@example.invalid', GIT_COMMITTER_NAME: 'v', GIT_COMMITTER_EMAIL: 'v@example.invalid' } })
  git('init', '-q', '-b', 'main')
  writeFileSync(join(repo, 'README'), 'demo\n')
  git('add', '.')
  git('commit', '-qm', 'init')
  const t = await Tui.start({ home: repo, config: `[worktrees]\ndirectory = "${join(base, 'wt')}"\n` })
  try {
    t.herdr('workspace', 'rename', '1', 'repo')
    t.prefix('G')
    await t.waitFor((s) => s.includes('↵ create and open'))
    for (let i = 0; i < 40; i++) t.write('\x7f')
    for (const c of 'feat') t.write(c)
    t.write('\r')
    await t.waitFor((s) => !s.includes('new worktree'), 10000)
    t.herdr('workspace', 'create', '--label', 'plain', '--cwd', base)
    await t.waitFor((s) => s.includes('plain') && s.includes('└─'), 8000)
    const before = labelsInOrder(t)
    const grouped = await t.screen()
    const from = locateAt(grouped, 'repo')
    const plain = locateAt(grouped, 'plain')
    await dragRow(t, from, plain.y + 1)
    await sleep(300)
    const mid = await t.screen()
    t.write(release(from.x, plain.y + 1))
    await sleep(800)
    const after = labelsInOrder(t)
    const done = await t.screen()
    note(`order before: ${JSON.stringify(before)}; after dragging the repo row below plain: ${JSON.stringify(after)}`)
    note(`--- grouped ---\n${grouped}\n--- mid-drag ---\n${mid}\n--- after ---\n${done}`)
    const ok = Array.isArray(after) && after[0] === 'plain' && after[1] === 'repo' && after.length === 3
    return { ok, expect: 'dragging a worktree group\'s repo row below another workspace moves the repo and its checkout together (workspace.move_block)' }
  } finally {
    await t.stop()
    rmSync(base, { recursive: true, force: true })
  }
})

// ---- slice 8: token-composed sidebar rows ----------------------------------------------

const TOKENS = `[ui.sidebar.spaces]
rows = [[{ token = "workspace", rules = [{ equals = "hideme", hide = true }] }, { token = "state_text", fg = "#ff0000" }], ["$missing"]]
row_gap = 1

[ui.sidebar.agents]
rows = [["state_icon", "state_text"], ["workspace"]]

[ui.sidebar.agents.rows_by_agent]
codex = [["agent", "workspace"]]
`

await check('17-8-token-rows', { config: TOKENS }, async (tui, note) => {
  tui.herdr('workspace', 'create', '--label', 'hideme')
  tui.herdr('workspace', 'create', '--label', 'gamma')
  tui.herdr('pane', 'report-agent', 'w1:p1', '--agent', 'claude', '--state', 'working', '--source', 'verify')
  const spaces = await tui.waitFor((s) => /workspace 1 · working/.test(s) && /gamma · unknown/.test(s))
  const screen = await tui.screen()
  const lines = screen.split('\n')
  const hidden = !lines.some((line) => line.includes('hideme'))
  const rowOf = (text) => lines.findIndex((line) => line.includes(text))
  const gap = rowOf('gamma · unknown') - rowOf('unknown') // hideme's row (only state_text left) to gamma's
  const agents = await tui.waitFor((s) => s.includes('agents') && /● working|◐ working|working\s*$/m.test(s))
  // Red state_text: the snapshot style of "working" on the workspace row.
  const snap = await tui.snapshot()
  const y = rowOf('workspace 1 · working')
  let red = false
  let x = 0
  for (const run of snap.lines[y]?.runs ?? []) {
    if (run.text?.includes('working') && run.fg === (0x1000000 | 0xff0000)) red = true
    x += run.width
  }
  note(`spaces rows 'workspace 1 · working' / 'gamma · unknown': ${spaces}; 'hideme' hidden by its rule: ${hidden}; rows from hidden-name entry to gamma: ${gap}; state_text drawn #ff0000: ${red}`)
  note(`agents card uses the custom rows: ${agents}`)
  tui.herdr('pane', 'split', '--direction', 'right')
  await sleep(400)
  tui.herdr('pane', 'report-agent', 'w1:p2', '--agent', 'codex', '--state', 'idle', '--source', 'verify')
  const byAgent = await tui.waitFor((s) => /codex · workspace 1/.test(s))
  note(`codex uses rows_by_agent ('codex · workspace 1'): ${byAgent}`)
  note(`--- screen ---\n${await tui.screen()}`)
  return { ok: spaces && hidden && red && agents && byAgent, expect: 'custom spaces rows (workspace · state_text in #ff0000, a hide rule, a missing $token dropped, row_gap), agents rows, and a codex rows_by_agent override all render' }
})

// ---- slice 7: popups ------------------------------------------------------------------

const POPUP = `[[keys.command]]
key = "prefix+y"
type = "popup"
command = "echo popup-hello; read answer; echo got-$answer; sleep 1"
width = "60%"
height = 10
`

await check('17-7-popup-command', { config: POPUP }, async (tui, note) => {
  tui.write('echo underneath\r')
  await tui.waitFor((s) => s.includes('underneath'))
  tui.prefix('y')
  const shown = await tui.waitFor((s) => s.includes(' popup ') && s.includes('popup-hello'))
  const screen = await tui.screen()
  const lines = screen.split('\n')
  const top = lines.findIndex((line) => line.includes(' popup '))
  const bottom = lines.findIndex((line, y) => y > top && /└─+┘/.test(line))
  note(`popup box '┌ popup ┐' with 'popup-hello': ${shown}; box rows ${top}..${bottom} (height ${bottom - top + 1}, asked 10)`)
  for (const c of 'yes') tui.write(c)
  tui.write('\r')
  const typed = await tui.waitFor((s) => s.includes('got-yes'))
  note(`typing reaches the popup, not the pane: ${typed}; pane line still 'underneath' only: ${!(await tui.screen()).includes('$ yes')}`)
  const closed = await tui.waitFor((s) => !s.includes('popup-hello'), 6000)
  note(`popup closes when its process exits: ${closed}`)
  note(`--- with the popup ---\n${screen}`)
  return { ok: shown && bottom - top + 1 === 10 && typed && closed, expect: '[[keys.command]] type = "popup" opens a floating 60%×10 box titled popup; keys go to it; it closes when the command exits' }
})

await check('17-7-popup-close-and-scrollback', { env: { EDITOR: 'less' } }, async (tui, note) => {
  tui.write('seq 1 40\r')
  await tui.waitFor((s) => s.includes('40'))
  tui.prefix('e')
  const editor = await tui.waitFor((s) => s.includes(' scrollback ') && /│1\s/.test(s))
  const screen = await tui.screen()
  note(`C-b e opens the scrollback in less inside a 'scrollback' popup: ${editor}`)
  const second = await tui.herdrRaw('popup.close')
  const gone = await tui.waitFor((s) => !s.includes(' scrollback '))
  const again = await tui.herdrRaw('popup.close')
  note(`herdr popup close: ${second.trim()} → closed: ${gone}; again: ${again.trim()}`)
  note(`--- scrollback popup ---\n${screen}`)
  return { ok: editor && gone && /"type":"ok"/.test(second) && again.includes('popup_not_open'), expect: "C-b e shows the scrollback in $EDITOR in a popup; herdr popup close closes it (ok), then answers popup_not_open" }
})

const OVERLAY = `[[keys.command]]
key = "prefix+y"
type = "pane"
command = "echo overlay-hello; read answer"
`

await check('17-7-overlay-pane-restores', { config: OVERLAY }, async (tui, note) => {
  tui.herdr('pane', 'split', '--direction', 'right')
  await tui.waitFor((s) => s.includes('pane 2'))
  tui.herdr('pane', 'focus', 'w1:p1')
  await sleep(300)
  const before = tui.herdr('pane', 'current')
  tui.prefix('y')
  const shown = await tui.waitFor((s) => s.includes('overlay-hello') && s.includes('[zoom]') && s.includes('3 panes'))
  const overlayScreen = await tui.screen()
  note(`C-b y covers the tab with the command's pane ('3 panes  [zoom]'): ${shown}`)
  tui.write('\r')
  const back = await tui.waitFor((s) => !s.includes('overlay-hello') && s.includes('pane 1') && s.includes('pane 2'))
  const after = tui.herdr('pane', 'current')
  const focusedBefore = /"pane_id":"([^"]+)"/.exec(before)?.[1]
  const focusedAfter = /"pane_id":"([^"]+)"/.exec(after)?.[1]
  note(`focused before: ${focusedBefore}; after the command exits: ${focusedAfter}; both panes drawn again (not zoomed): ${back}`)
  note(`--- overlay ---\n${overlayScreen}`)
  return { ok: shown && back && focusedBefore === 'w1:p1' && focusedAfter === 'w1:p1', expect: 'a type = "pane" command covers the tab zoomed; when it exits, the pane it covered (w1:p1) is focused again and the tab is unzoomed' }
})

// ---- summary ----------------------------------------------------------------------
const failed = results.filter((result) => !result.ok)
process.stdout.write(`\n${results.length - failed.length}/${results.length} passed; captures in ${OUT}\n`)
process.exit(failed.length > 0 ? 1 : 0)
