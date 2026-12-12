#!/usr/bin/env node
/**
 * Phase 18 verification driver: a real, built daemon with a temp HOME and data root per
 * check, driven through herdr's CLI (`--compat herdr`) the way a user or a hook would.
 * Not a test suite: each check writes what it saw to `phases/verify-18/<check>.txt`,
 * headed by PASS or FAIL and what it expected, so a reader can open the evidence.
 *
 *   pnpm build && node packages/client/scripts/verify-phase18.mjs [check-prefix…]
 */

import { execFile } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { resolveDaemonPaths, spawnDetachedDaemon, probeDaemon, isProcessAlive } from '@leap-chorus/daemon'

const here = dirname(fileURLToPath(import.meta.url))
const CLIENT = join(here, '..', 'dist', 'main.js')
const OUT = join(here, '..', '..', '..', 'phases', 'verify-18')
mkdirSync(OUT, { recursive: true })

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

async function waitUntil(check, timeoutMs = 8000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await check()) return true
    await sleep(60)
  }
  return false
}

class Daemon {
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
      ...process.env,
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

const readdirSyncSafe = (path) => {
  try {
    return readdirSync(path)
  } catch {
    return []
  }
}

const results = []

/** One check: `run(note)` returns `{ ok, expect }`; `note(text)` appends evidence. */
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
  const body = notes.join('\n').replace(/\/(?:private\/)?var\/folders\/[^\s"']*?\/(v18-[A-Za-z0-9]+)/gu, '<tmp>/$1').replace(/v18-[A-Za-z0-9]{6}/gu, 'v18-XXXXXX')
  writeFileSync(join(OUT, `${name}.txt`), `${outcome.ok ? 'PASS' : 'FAIL'} ${name}\nexpected: ${outcome.expect}\n\n--- evidence ---\n${body}\n`)
  results.push({ name, ok: outcome.ok })
  process.stdout.write(`${outcome.ok ? 'PASS' : 'FAIL'}  ${name}  (${outcome.expect})\n`)
}

/** A stand-in agent: an executable in $HOME/bin that just stays in the foreground. */
function fakeAgent(daemon, name) {
  const path = join(daemon.home, 'bin', name)
  writeFileSync(path, '#!/bin/sh\necho "fake $0 started"\nsleep 600\n')
  chmodSync(path, 0o755)
}

/** Serve `files` (path -> body) on localhost; counts requests per path. */
async function serve(files) {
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

const bundled = (id) => readFileSync(join(here, '..', '..', 'detect', 'manifests', `${id}.toml`), 'utf8')
const withVersion = (toml, version) => toml.replace(/^version = "[^"]+"/mu, `version = "${version}"`)

// ---- slice 1: herdr's 24 agents -----------------------------------------------------

await check('18-1-agents-detected', async (note) => {
  const daemon = await Daemon.start()
  try {
    for (const name of ['droid', 'gemini', 'kiro-cli']) fakeAgent(daemon, name)
    await daemon.herdr('workspace', 'create', '--cwd', daemon.home)
    const seen = {}
    for (const [command, expected] of [['droid', 'droid'], ['gemini', 'gemini'], ['kiro-cli', 'kiro']]) {
      const split = (await daemon.json('pane', 'split', '--direction', 'down'))?.result
      const pane = split?.pane?.pane_id
      await daemon.herdr('pane', 'run', pane, command)
      let agent = null
      await waitUntil(async () => {
        agent = (await daemon.json('pane', 'get', pane))?.result?.pane?.agent ?? null
        return agent === expected
      }, 8000)
      seen[command] = agent
      note(`pane ${pane} running a process named '${command}': pane get reports agent = ${JSON.stringify(agent)} (expected ${JSON.stringify(expected)})`)
    }
    const manifests = (await daemon.json('server', 'agent-manifests', '--json'))?.result?.manifests ?? []
    note(`server agent-manifests lists ${manifests.length} manifests: ${manifests.map((m) => m.agent).join(' ')}`)
    const ok = seen['droid'] === 'droid' && seen['gemini'] === 'gemini' && seen['kiro-cli'] === 'kiro' && manifests.length === 22
    return { ok, expect: "processes named droid, gemini and kiro-cli are detected as herdr's droid, gemini and kiro; 22 manifests are loaded" }
  } finally {
    await daemon.stop()
  }
})

await check('18-1-agent-start-kinds', async (note) => {
  const daemon = await Daemon.start()
  try {
    fakeAgent(daemon, 'amp')
    await daemon.herdr('workspace', 'create', '--cwd', daemon.home)
    await sleep(800)
    const unknown = (await daemon.run(['agent', 'start', 'nope', '--kind', 'nonesuch', '--pane', 'w1:p1']))
    note(`agent start --kind nonesuch → exit ${unknown.code}: ${unknown.out.trim()}`)
    const started = (await daemon.run(['agent', 'start', 'reviewer', '--kind', 'amp', '--pane', 'w1:p1', '--timeout', '20000']))
    note(`agent start reviewer --kind amp → exit ${started.code}: ${started.out.trim().slice(0, 400)}`)
    let info = null
    await waitUntil(async () => {
      info = (await daemon.json('agent', 'get', 'reviewer'))?.result?.agent ?? null
      return info?.agent === 'amp'
    }, 10000)
    note(`agent get reviewer → name ${JSON.stringify(info?.name)}, agent ${JSON.stringify(info?.agent)}, launch_pending ${info?.launch_pending}`)
    const ok = unknown.code !== 0 && /unsupported/u.test(unknown.out) && started.code === 0 && info?.agent === 'amp' && info?.name === 'reviewer'
    return { ok, expect: "agent start refuses an unknown kind and starts 'amp' (a kind that was unsupported before), which is then detected under its name" }
  } finally {
    await daemon.stop()
  }
})

// ---- slice 2: the remote manifest feed ------------------------------------------------

const CATALOG = `schema_version = 1

[[agents]]
id = "codex"
path = "manifests/codex.toml"

[[agents]]
id = "claude"
path = "manifests/claude.toml"

[[agents]]
id = "some-future-agent"
path = "manifests/future.toml"
`

const feedFiles = () => ({
  'index.toml': CATALOG,
  // A newer codex manifest: accepted and cached.
  'manifests/codex.toml': withVersion(bundled('codex'), '2099.01.01.1'),
  // A claude manifest for an engine this build does not have: refused, bundled stays.
  'manifests/claude.toml': withVersion(bundled('claude'), '2099.01.01.1').replace(/^min_engine_version = \d+/mu, 'min_engine_version = 99')
})

const row = (manifests, agent) => manifests.find((m) => m.agent === agent) ?? {}

await check('18-2-update-agent-manifests', async (note) => {
  const feed = await serve(feedFiles())
  const daemon = await Daemon.start()
  const url = { LEAP_CHORUS_AGENT_DETECTION_MANIFEST_CATALOG_URL: `${feed.url}/index.toml` }
  try {
    const before = (await daemon.herdr('server', 'agent-manifests'))
    note(`--- before (herdr server agent-manifests) ---\n${before.split('\n').slice(0, 6).join('\n')}`)
    const update = (await daemon.run(['server', 'update-agent-manifests'], url))
    note(`--- herdr server update-agent-manifests → exit ${update.code} ---\n${update.out.trimEnd()}`)
    const after = (await daemon.json('server', 'agent-manifests', '--json'))?.result ?? {}
    const codex = row(after.manifests ?? [], 'codex')
    const claude = row(after.manifests ?? [], 'claude')
    note(`codex: ${JSON.stringify(codex)}`)
    note(`claude: ${JSON.stringify(claude)}`)
    const cached = existsSync(join(daemon.root, 'agent-detection', 'remote', 'codex.toml'))
    const status = existsSync(join(daemon.root, 'agent-detection', 'status.toml')) ? readFileSync(join(daemon.root, 'agent-detection', 'status.toml'), 'utf8') : '(missing)'
    note(`--- <data root>/agent-detection/status.toml ---\n${status.trimEnd()}`)
    const again = (await daemon.run(['server', 'update-agent-manifests'], url))
    const second = (await daemon.json('server', 'agent-manifests', '--json'))?.result ?? {}
    note(`second update → exit ${again.code}; codex remote_update_result: ${row(second.manifests ?? [], 'codex').remote_update_result}`)
    const ok = /bundled/u.test(before) && /last check: never/u.test(before) && update.code === 0 && cached &&
      codex.source_kind === 'remote' && codex.active_version === '2099.01.01.1' && codex.remote_update_result === 'updated' &&
      claude.source_kind === 'bundled' && claude.remote_update_result === 'failed' && claude.remote_update_error === 'manifest requires engine 99, current engine is 3' &&
      typeof after.last_check_unix === 'number' && row(second.manifests ?? [], 'codex').remote_update_result === 'current'
    return { ok, expect: 'the CLI fetches the catalog: the newer codex manifest becomes the active (remote) one, a claude manifest needing engine 99 is refused with the reason and bundled stays, an unknown agent is skipped, a second run reports current' }
  } finally {
    await daemon.stop()
    await feed.close()
  }
})

await check('18-2-update-fails-cleanly', async (note) => {
  const daemon = await Daemon.start()
  try {
    const dead = { LEAP_CHORUS_AGENT_DETECTION_MANIFEST_CATALOG_URL: 'http://127.0.0.1:9/index.toml' }
    const text = (await daemon.run(['server', 'update-agent-manifests'], dead))
    const json = (await daemon.run(['server', 'update-agent-manifests', '--json'], dead))
    note(`unreachable catalog → exit ${text.code}: ${text.out.trim()}`)
    note(`--json → exit ${json.code}: ${json.out.trim()}`)
    const codex = row((await daemon.json('server', 'agent-manifests', '--json'))?.result?.manifests ?? [], 'codex')
    note(`codex afterwards: source_kind ${codex.source_kind}`)
    const ok = text.code === 1 && /failed to update agent detection manifests/u.test(text.out) && /agent_manifest_update_failed/u.test(json.out) && codex.source_kind === 'bundled'
    return { ok, expect: "an unreachable catalog exits 1 with herdr's message (agent_manifest_update_failed under --json) and leaves the bundled manifests in force" }
  } finally {
    await daemon.stop()
  }
})

await check('18-2-background-check', async (note) => {
  const feed = await serve(feedFiles())
  const url = { LEAP_CHORUS_AGENT_DETECTION_MANIFEST_CATALOG_URL: `${feed.url}/index.toml`, LEAP_CHORUS_BACKGROUND_UPDATES: '1' }
  // Default config: the key is off, so a daemon that is allowed to check still does not.
  const quiet = await Daemon.start({ env: url })
  await sleep(2500)
  const quietHits = feed.hits['index.toml'] ?? 0
  const quietCodex = row((await quiet.json('server', 'agent-manifests', '--json'))?.result?.manifests ?? [], 'codex')
  note(`default config (update.manifest_check unset): catalog requests after 2.5 s = ${quietHits}; codex source_kind ${quietCodex.source_kind}`)
  // Turned on by a config reload: herdr checks at once.
  writeFileSync(quiet.configPath, `${readFileSync(quiet.configPath, 'utf8')}\n[update]\nmanifest_check = true\n`)
  note(`reload after writing [update] manifest_check = true: ${(await quiet.herdr('server', 'reload-config')).trim().slice(0, 200)}`)
  let reloaded = {}
  await waitUntil(async () => {
    reloaded = row((await quiet.json('server', 'agent-manifests', '--json'))?.result?.manifests ?? [], 'codex')
    return reloaded.source_kind === 'remote'
  }, 10000)
  note(`after the reload: catalog requests = ${feed.hits['index.toml'] ?? 0}; codex source_kind ${reloaded.source_kind}, active ${reloaded.active_version}`)
  await quiet.stop()
  // On from the start: checked at startup, no CLI involved.
  const before = feed.hits['index.toml'] ?? 0
  const eager = await Daemon.start({ env: url, config: '[update]\nmanifest_check = true\n' })
  let started = {}
  await waitUntil(async () => {
    started = row((await eager.json('server', 'agent-manifests', '--json'))?.result?.manifests ?? [], 'codex')
    return started.source_kind === 'remote'
  }, 10000)
  note(`manifest_check = true at startup: catalog requests during startup = ${(feed.hits['index.toml'] ?? 0) - before}; codex source_kind ${started.source_kind}`)
  await eager.stop()
  await feed.close()
  const ok = quietHits === 0 && quietCodex.source_kind === 'bundled' && reloaded.source_kind === 'remote' && started.source_kind === 'remote'
  return { ok, expect: 'with the key unset the daemon makes no request; a reload that turns update.manifest_check on checks at once and activates the remote manifest; a daemon started with it on checks at startup' }
})

// ---- slice 3: the agent book survives a restart ---------------------------------------

const git = (cwd, ...args) => new Promise((resolve, reject) => {
  execFile('git', ['-C', cwd, ...args], {
    encoding: 'utf8',
    env: { ...process.env, GIT_AUTHOR_NAME: 'v', GIT_AUTHOR_EMAIL: 'v@example.invalid', GIT_COMMITTER_NAME: 'v', GIT_COMMITTER_EMAIL: 'v@example.invalid' }
  }, (error, stdout, stderr) => (error === null ? resolve(stdout) : reject(new Error(stderr))))
})

await check('18-3-book-survives-restart', async (note) => {
  let daemon = await Daemon.start({ config: `[worktrees]\ndirectory = "__WT__"\n` })
  // The worktree directory has to sit outside the repository; patch the placeholder in.
  writeFileSync(daemon.configPath, readFileSync(daemon.configPath, 'utf8').replace('__WT__', join(daemon.root, 'wt')))
  await daemon.herdr('server', 'reload-config')
  const root = daemon.root
  try {
    const repo = join(daemon.home, 'repo')
    mkdirSync(repo)
    await git(repo, 'init', '-q', '-b', 'main')
    writeFileSync(join(repo, 'README'), 'demo\n')
    await git(repo, 'add', '.')
    await git(repo, 'commit', '-qm', 'init')
    fakeAgent(daemon, 'claude')
    await daemon.herdr('workspace', 'create', '--cwd', repo)
    const created = await daemon.run(['worktree', 'create', '--cwd', repo, '--branch', 'feat'])
    note(`worktree create --branch feat → exit ${created.code}`)
    await daemon.herdr('pane', 'run', 'w1:p1', 'claude')
    await waitUntil(async () => (await daemon.json('pane', 'get', 'w1:p1'))?.result?.pane?.agent === 'claude', 8000)
    // What claude's own hook would send: its state, then its session and resume command.
    await daemon.herdr('pane', 'report-agent', 'w1:p1', '--agent', 'claude', '--state', 'idle', '--source', 'herdr:claude', '--agent-session-id', 'sess-123', '--', 'claude', '--resume', 'sess-123')
    const before = (await daemon.json('pane', 'get', 'w1:p1'))?.result?.pane ?? {}
    const spacesBefore = ((await daemon.json('workspace', 'list'))?.result?.workspaces ?? []).map((w) => ({ id: w.workspace_id, worktree: w.worktree?.checkout_path ? 'yes' : 'no', linked: w.worktree?.is_linked_worktree ?? null }))
    note(`before the restart: pane agent ${JSON.stringify(before.agent)}, agent_session ${JSON.stringify(before.agent_session)}`)
    note(`before the restart: workspaces ${JSON.stringify(spacesBefore)}`)
    await daemon.stop({ remove: false })
    const session = JSON.parse(readFileSync(join(root, 'daemon', readdirSyncSafe(join(root, 'daemon')).find((name) => name.startsWith('session-')) ?? 'session-v1.json'), 'utf8'))
    note(`--- herdrAgents in the session file ---\n${JSON.stringify(session.herdrAgents, null, 2)}`)
    daemon = await Daemon.start({ root })
    // Past two detection polls: the saved label with no process behind it must not end the session.
    await sleep(2000)
    const after = (await daemon.json('pane', 'get', 'w1:p1'))?.result?.pane ?? {}
    const spacesAfter = ((await daemon.json('workspace', 'list'))?.result?.workspaces ?? []).map((w) => ({ id: w.workspace_id, worktree: w.worktree?.checkout_path ? 'yes' : 'no', linked: w.worktree?.is_linked_worktree ?? null }))
    note(`after the restart: pane agent_session ${JSON.stringify(after.agent_session)}`)
    note(`after the restart: workspaces ${JSON.stringify(spacesAfter)}`)
    const saved = session.herdrAgents?.panes ?? {}
    const savedPane = Object.values(saved)[0] ?? {}
    const ok = created.code === 0 && before.agent_session?.value === 'sess-123' &&
      savedPane.agentSession?.value === 'sess-123' && JSON.stringify(savedPane.agentResume?.argv) === JSON.stringify(['claude', '--resume', 'sess-123']) &&
      Object.keys(session.herdrAgents?.worktrees ?? {}).length === 2 &&
      after.agent_session?.value === 'sess-123' && JSON.stringify(spacesAfter) === JSON.stringify(spacesBefore) && spacesAfter.some((w) => w.linked === true)
    return { ok, expect: "an agent's reported session and resume command, and both workspaces' worktree membership, are written to the session file and are there again after the daemon restarts" }
  } finally {
    await daemon.stop()
  }
})

await check('18-3-session-ends-with-agent', async (note) => {
  const daemon = await Daemon.start()
  try {
    fakeAgent(daemon, 'claude')
    await daemon.herdr('workspace', 'create', '--cwd', daemon.home)
    await daemon.herdr('pane', 'run', 'w1:p1', 'claude')
    await waitUntil(async () => (await daemon.json('pane', 'get', 'w1:p1'))?.result?.pane?.agent === 'claude', 8000)
    await daemon.herdr('pane', 'report-agent', 'w1:p1', '--agent', 'claude', '--state', 'idle', '--source', 'herdr:claude', '--agent-session-id', 'sess-456', '--', 'claude', '--resume', 'sess-456')
    const running = (await daemon.json('pane', 'get', 'w1:p1'))?.result?.pane ?? {}
    note(`while the agent runs: agent_session ${JSON.stringify(running.agent_session)}`)
    // The user quits the agent: Ctrl+C ends the fake's sleep and the script with it.
    await daemon.herdr('pane', 'send-keys', 'w1:p1', 'ctrl+c')
    let gone = {}
    await waitUntil(async () => {
      gone = (await daemon.json('pane', 'get', 'w1:p1'))?.result?.pane ?? {}
      return gone.agent_status === 'done' && gone.agent_session === undefined
    }, 8000)
    note(`after the agent exits: agent_status ${JSON.stringify(gone.agent_status)}, agent_session ${JSON.stringify(gone.agent_session)}`)
    await daemon.stop({ remove: false })
    const dir = join(daemon.root, 'daemon')
    const session = JSON.parse(readFileSync(join(dir, readdirSyncSafe(dir).find((name) => name.startsWith('session-')) ?? 'session-v1.json'), 'utf8'))
    note(`herdrAgents.panes in the session file afterwards: ${JSON.stringify(session.herdrAgents?.panes)}`)
    const ok = running.agent_session?.value === 'sess-456' && gone.agent_session === undefined && Object.keys(session.herdrAgents?.panes ?? {}).length === 0
    return { ok, expect: 'when the agent exits its session and resume command are dropped and are not written to the session file, so a restart has nothing to resume' }
  } finally {
    await daemon.stop()
  }
})

// ---- summary ----------------------------------------------------------------------
const failed = results.filter((result) => !result.ok)
process.stdout.write(`\n${results.length - failed.length}/${results.length} passed; evidence in ${OUT}\n`)
process.exitCode = failed.length > 0 ? 1 : 0
