/**
 * Shared by the phase verification drivers that need a real daemon but no TUI
 * (`verify-phase18.mjs`, `verify-phase19.mjs`): a built daemon with a temp HOME and
 * data root per check, driven through herdr's CLI (`--compat herdr`), and a `check`
 * that writes what it saw to `phases/verify-<n>/<check>.txt` headed by PASS or FAIL.
 */

import { execFile } from 'node:child_process'
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { resolveDaemonPaths, spawnDetachedDaemon, probeDaemon, isProcessAlive } from '@leap-chorus/daemon'

export const here = dirname(fileURLToPath(import.meta.url))
const CLIENT = join(here, '..', 'dist', 'main.js')
/**
 * Variables that relocate an agent's configuration directory. A check must never be able
 * to reach the real one, so they are dropped from every daemon started here.
 */
export const AGENT_DIR_VARS = [
  'PI_CODING_AGENT_DIR', 'PI_CONFIG_DIR', 'CLAUDE_CONFIG_DIR', 'CODEX_HOME', 'KIMI_CODE_HOME', 'COPILOT_HOME', 'QODER_CONFIG_DIR',
  'QWEN_HOME', 'CURSOR_CONFIG_DIR', 'ANTIGRAVITY_CLI_CONFIG_DIR', 'GROK_CONFIG_DIR', 'GROK_HOME', 'HERMES_HOME', 'OPENCODE_CONFIG_DIR',
  'XDG_STATE_HOME'
]

export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

export async function waitUntil(check, timeoutMs = 8000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await check()) return true
    await sleep(60)
  }
  return false
}

export class Daemon {
  /** `root` reuses a data root (a restart); otherwise a fresh one. */
  static async start({ config = '', env: extraEnv = {}, root: existing } = {}) {
    const root = existing ?? mkdtempSync(join(tmpdir(), 'v18-'))
    const home = join(root, 'home')
    mkdirSync(join(home, 'bin'), { recursive: true })
    const paths = resolveDaemonPaths({ dataRoot: root })
    const configPath = join(root, 'config.toml')
    if (existing === undefined || config.length > 0) {
      writeFileSync(configPath, `[terminal]\ndefault_shell = "/bin/sh"\nshell_mode = "non_login"\n${config}`)
    }
    const env = {
      ...Object.fromEntries(Object.entries(process.env).filter(([name]) => !AGENT_DIR_VARS.includes(name))),
      HOME: home,
      XDG_CONFIG_HOME: join(home, '.config'),
      LEAP_CHORUS_CONFIG: configPath,
      LEAP_CHORUS_DATA_DIR: root,
      TERM: 'xterm-256color',
      PS1: '$ ',
      SHELL: '/bin/sh',
      // Fake agents live in $HOME/bin, ahead of anything installed on this machine.
      PATH: `${join(home, 'bin')}:${process.env.PATH}`,
      // No background network checks unless a check turns them on.
      LEAP_CHORUS_BACKGROUND_UPDATES: '0',
      ...extraEnv
    }
    const pid = spawnDetachedDaemon({ paths, env })
    await waitUntil(async () => (await probeDaemon(paths)) !== null, 10000)
    return new Daemon(root, home, env, pid, configPath)
  }

  constructor(root, home, env, pid, configPath) {
    Object.assign(this, { root, home, env, pid, configPath })
  }

  /**
   * herdr's CLI against this daemon: `{ code, out }`, stdout and stderr together.
   * Asynchronous, so the feed server in this process can answer while the CLI runs.
   */
  run(args, extraEnv = {}) {
    return new Promise((resolve) => {
      execFile(process.execPath, [CLIENT, '--data-root', this.root, '--compat', 'herdr', ...args], {
        env: { ...this.env, ...extraEnv }, encoding: 'utf8', timeout: 40000
      }, (error, stdout, stderr) => {
        resolve({ code: error === null ? 0 : (typeof error.code === 'number' ? error.code : -1), out: `${stdout ?? ''}${stderr ?? ''}` })
      })
    })
  }

  async herdr(...args) {
    return (await this.run(args)).out
  }

  async json(...args) {
    try {
      return JSON.parse(await this.herdr(...args))
    } catch {
      return null
    }
  }

  /** Stop the daemon; the data root stays unless `remove`. */
  async stop({ remove = true } = {}) {
    try {
      process.kill(this.pid, 'SIGTERM')
    } catch {}
    await waitUntil(() => !isProcessAlive(this.pid), 5000)
    if (isProcessAlive(this.pid)) {
      try {
        process.kill(this.pid, 'SIGKILL')
      } catch {}
    }
    if (remove) rmSync(this.root, { recursive: true, force: true })
  }
}

export const readdirSyncSafe = (path) => {
  try {
    return readdirSync(path)
  } catch {
    return []
  }
}

/**
 * A driver for one phase: `check(name, run)` where `run(note)` returns `{ ok, expect }`
 * and `note(text)` appends evidence; `finish()` prints the tally and sets the exit code.
 */
export function createDriver(phase) {
  const out = join(here, '..', '..', '..', 'phases', `verify-${phase}`)
  mkdirSync(out, { recursive: true })
  const results = []
  async function check(name, run) {
    const filter = process.argv.slice(2)
    if (filter.length > 0 && !filter.some((prefix) => name.startsWith(prefix))) return
    const notes = []
    let outcome
    try {
      outcome = await run((text) => notes.push(String(text).trimEnd()))
    } catch (error) {
      outcome = { ok: false, expect: `threw: ${error?.stack ?? error}` }
    }
    // Temp paths differ per run; captures should not.
    const body = notes.join('\n').replace(/\/(?:private\/)?var\/folders\/[^\s"']*?\/(v\d\d-[A-Za-z0-9]+)/gu, '<tmp>/$1').replace(/(v\d\d)-[A-Za-z0-9]{6}/gu, '$1-XXXXXX')
    writeFileSync(join(out, `${name}.txt`), `${outcome.ok ? 'PASS' : 'FAIL'} ${name}\nexpected: ${outcome.expect}\n\n--- evidence ---\n${body}\n`)
    results.push({ name, ok: outcome.ok })
    process.stdout.write(`${outcome.ok ? 'PASS' : 'FAIL'}  ${name}  (${outcome.expect})\n`)
  }
  function finish() {
    const failed = results.filter((result) => !result.ok)
    process.stdout.write(`\n${results.length - failed.length}/${results.length} passed; evidence in ${out}\n`)
    process.exitCode = failed.length > 0 ? 1 : 0
  }
  return { check, finish }
}

/** A stand-in agent: an executable in $HOME/bin that just stays in the foreground. */
export function fakeAgent(daemon, name) {
  const path = join(daemon.home, 'bin', name)
  writeFileSync(path, '#!/bin/sh\necho "fake $0 started"\nsleep 600\n')
  chmodSync(path, 0o755)
}

/** Serve `files` (path -> body) on localhost; counts requests per path. */
export async function serve(files) {
  const hits = {}
  const server = createServer((request, response) => {
    const path = (request.url ?? '/').replace(/^\//u, '')
    hits[path] = (hits[path] ?? 0) + 1
    const body = files[path]
    if (body === undefined) {
      response.writeHead(404).end('not found')
      return
    }
    response.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' }).end(body)
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address()
  return { url: `http://127.0.0.1:${port}`, hits, close: () => new Promise((resolve) => server.close(resolve)) }
}


/** `git -C cwd …` with a fixed identity, for checks that need a repository. */
export const git = (cwd, ...args) => new Promise((resolve, reject) => {
  execFile('git', ['-C', cwd, ...args], {
    encoding: 'utf8',
    env: { ...process.env, GIT_AUTHOR_NAME: 'v', GIT_AUTHOR_EMAIL: 'v@example.invalid', GIT_COMMITTER_NAME: 'v', GIT_COMMITTER_EMAIL: 'v@example.invalid' }
  }, (error, stdout, stderr) => (error === null ? resolve(stdout) : reject(new Error(stderr))))
})
