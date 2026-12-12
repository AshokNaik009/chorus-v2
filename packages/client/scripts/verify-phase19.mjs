#!/usr/bin/env node
/**
 * Phase 19 verification driver: restart a real, built daemon on the same data root and
 * look at what comes back. Each check writes its evidence to
 * `phases/verify-19/<check>.txt`, headed by PASS or FAIL and what it expected.
 *
 *   pnpm build && node packages/client/scripts/verify-phase19.mjs [check-prefix…]
 */

import { chmodSync, existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { Daemon, createDriver, readdirSyncSafe, sleep, waitUntil } from './verify-lib.mjs'

const { check, finish } = createDriver('19')

/**
 * A stand-in agent that says how it was started: one line per launch in
 * `$HOME/launches.log`, `<seconds> <name> <arguments>`, then it stays in the foreground.
 */
function loggingAgent(daemon, name) {
  const path = join(daemon.home, 'bin', name)
  writeFileSync(path, `#!/bin/sh\nprintf '%s ${name} %s\\n' "$(perl -MTime::HiRes=time -e 'printf "%.3f", time')" "$*" >> "$HOME/launches.log"\necho "fake ${name} $*"\nsleep 600\n`)
  chmodSync(path, 0o755)
}

const launches = (daemon) => {
  const path = join(daemon.home, 'launches.log')
  if (!existsSync(path)) return []
  return readFileSync(path, 'utf8').trim().split('\n').filter((line) => line.length > 0).map((line) => {
    const [at, name, ...args] = line.split(' ')
    return { at: Number(at), name, args: args.join(' ') }
  })
}

const sessionFile = (daemon) => {
  const dir = join(daemon.root, 'daemon')
  return JSON.parse(readFileSync(join(dir, readdirSyncSafe(dir).find((name) => name.startsWith('session-')) ?? 'session-v1.json'), 'utf8'))
}

/** Run a fake agent in a pane and wait until the daemon sees it. */
async function runAgent(daemon, pane, command, agent = command) {
  await daemon.herdr('pane', 'run', pane, command)
  await waitUntil(async () => (await daemon.json('pane', 'get', pane))?.result?.pane?.agent === agent, 8000)
}

const paneOf = async (daemon, pane) => (await daemon.json('pane', 'get', pane))?.result?.pane ?? {}

// ---- slice 1: agents resume in their restored panes ----------------------------------

await check('19-1-agents-resume-on-restart', async (note) => {
  let daemon = await Daemon.start({ config: '[session]\nstartup_per_agent_delay_ms = 1500\n' })
  const root = daemon.root
  try {
    loggingAgent(daemon, 'claude')
    loggingAgent(daemon, 'codex')
    await daemon.herdr('workspace', 'create', '--cwd', daemon.home)
    const second = (await daemon.json('pane', 'split', '--direction', 'right'))?.result?.pane?.pane_id
    const third = (await daemon.json('pane', 'split', '--direction', 'down'))?.result?.pane?.pane_id
    await sleep(600)
    // Pane 1: a named, managed claude whose hook reported its session and resume command.
    const started = await daemon.run(['agent', 'start', 'reviewer', '--kind', 'claude', '--pane', 'w1:p1', '--timeout', '20000'])
    note(`agent start reviewer --kind claude → exit ${started.code}`)
    await daemon.herdr('pane', 'report-agent', 'w1:p1', '--agent', 'claude', '--state', 'idle', '--source', 'herdr:claude', '--agent-session-id', 'sess-A', '--', 'claude', '--resume', 'sess-A', '--model', 'opus 5')
    // Pane 2: a codex whose hook reported only its session id.
    await runAgent(daemon, second, 'codex')
    await daemon.herdr('pane', 'report-agent-session', second, '--agent', 'codex', '--source', 'herdr:codex', '--agent-session-id', 'thread-B')
    // Pane 3: a plain shell.
    const before = launches(daemon)
    note(`before the restart: launches ${JSON.stringify(before.map((l) => `${l.name} ${l.args}`.trim()))}`)
    note(`before the restart: ${second} agent_session ${JSON.stringify((await paneOf(daemon, second)).agent_session)}`)
    await daemon.stop({ remove: false })
    note(`--- herdrAgents in the session file ---\n${JSON.stringify(sessionFile(daemon).herdrAgents?.panes, null, 2)}`)

    daemon = await Daemon.start({ root })
    let after = []
    await waitUntil(() => {
      after = launches(daemon).slice(before.length)
      return after.length >= 2
    }, 12000)
    await sleep(1500)
    after = launches(daemon).slice(before.length)
    note(`after the restart: launches ${JSON.stringify(after.map((l) => `${l.name} ${l.args}`.trim()))}`)
    const gap = after.length >= 2 ? after[1].at - after[0].at : null
    note(`seconds between the two resumes: ${gap === null ? 'n/a' : gap.toFixed(2)} (startup_per_agent_delay_ms = 1500)`)
    let reviewer = null
    await waitUntil(async () => {
      reviewer = (await daemon.json('agent', 'get', 'reviewer'))?.result?.agent ?? null
      return reviewer?.agent === 'claude' && reviewer?.launch_pending === false
    }, 12000)
    note(`agent get reviewer → name ${JSON.stringify(reviewer?.name)}, agent ${JSON.stringify(reviewer?.agent)}, pane ${reviewer?.pane_id}, launch_pending ${reviewer?.launch_pending}`)
    const codexPane = await paneOf(daemon, second)
    const shellPane = await paneOf(daemon, third)
    note(`${second}: agent ${JSON.stringify(codexPane.agent)}, agent_session ${JSON.stringify(codexPane.agent_session?.value)}; ${third} (plain shell): agent ${JSON.stringify(shellPane.agent)}`)
    const ok = started.code === 0 && after.length === 2 &&
      after[0].name === 'claude' && after[0].args === '--resume sess-A --model opus 5' &&
      after[1].name === 'codex' && after[1].args === 'resume thread-B' &&
      gap !== null && gap >= 1.3 && gap < 6 &&
      reviewer?.name === 'reviewer' && reviewer?.agent === 'claude' && reviewer?.pane_id === 'w1:p1' &&
      codexPane.agent === 'codex' && shellPane.agent === null
    return { ok, expect: "after a restart the claude pane runs the resume command its hook reported, the codex pane runs herdr's plan for its session (codex resume <id>) one delay later, the name 'reviewer' is back on its pane, and the plain shell is left alone" }
  } finally {
    await daemon.stop()
  }
})

await check('19-1-resume-off-and-dedupe', async (note) => {
  let daemon = await Daemon.start()
  const root = daemon.root
  try {
    loggingAgent(daemon, 'claude')
    await daemon.herdr('workspace', 'create', '--cwd', daemon.home)
    const second = (await daemon.json('pane', 'split', '--direction', 'right'))?.result?.pane?.pane_id
    await sleep(600)
    // Two panes whose agents report the same session: herdr resumes it in one of them.
    for (const pane of ['w1:p1', second]) {
      await runAgent(daemon, pane, 'claude')
      await daemon.herdr('pane', 'report-agent-session', pane, '--agent', 'claude', '--source', 'herdr:claude', '--agent-session-id', 'sess-D')
    }
    const before = launches(daemon).length
    await daemon.stop({ remove: false })

    // First restart with resume turned off: nothing is typed, the sessions stay saved.
    writeFileSync(daemon.configPath, `${readFileSync(daemon.configPath, 'utf8')}\n[session]\nresume_agents_on_restore = false\n`)
    daemon = await Daemon.start({ root })
    await sleep(3000)
    const off = launches(daemon).slice(before)
    const kept = Object.keys(sessionFile(daemon).herdrAgents?.panes ?? {}).length
    note(`resume_agents_on_restore = false: launches after the restart ${JSON.stringify(off)}; panes with a saved session still in the file: ${kept}`)
    await daemon.stop({ remove: false })

    // Second restart with it on again (the default).
    writeFileSync(daemon.configPath, readFileSync(daemon.configPath, 'utf8').replace('resume_agents_on_restore = false', 'resume_agents_on_restore = true'))
    daemon = await Daemon.start({ root })
    let on = []
    await waitUntil(() => {
      on = launches(daemon).slice(before)
      return on.length >= 1
    }, 12000)
    await sleep(2500)
    on = launches(daemon).slice(before)
    note(`resume_agents_on_restore = true: launches after the restart ${JSON.stringify(on.map((l) => `${l.name} ${l.args}`.trim()))}`)
    const first = await paneOf(daemon, 'w1:p1')
    const other = await paneOf(daemon, second)
    note(`w1:p1 agent ${JSON.stringify(first.agent)} (status ${first.agent_status}); ${second} agent_status ${JSON.stringify(other.agent_status)}, agent_session ${JSON.stringify(other.agent_session)}`)
    const ok = off.length === 0 && kept === 2 && on.length === 1 && on[0].name === 'claude' && on[0].args === '--resume sess-D' && other.agent_session === undefined
    return { ok, expect: 'with resume_agents_on_restore = false a restart types nothing and keeps the saved sessions; with it on, a session two panes both reported is resumed in the first pane only' }
  } finally {
    await daemon.stop()
  }
})

finish()
