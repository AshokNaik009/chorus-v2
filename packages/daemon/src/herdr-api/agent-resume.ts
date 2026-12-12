/**
 * Resume agents after a daemon restart: herdr's `session.resume_agents_on_restore`.
 *
 * Ported from herdr (Apache-2.0, e8d7d970): `src/agent_resume.rs` (`plan`,
 * `is_official_agent_source`, `validate_resume_argv`, `ReportedAgentResume::plan`),
 * `src/persist/restore.rs` (`pane_restore_startup`: which plan a pane gets, and that a
 * session is resumed in one pane only) and `src/app/agent_resume.rs` (the command typed
 * into the restored pane's shell, `session.startup_per_agent_delay_ms` apart).
 *
 * A restored pane has a new shell and nothing else. When what was saved for it
 * (`AgentBook.restore`) says which conversation its agent was in, the agent's own
 * resume command is typed into that shell, exactly as a user would.
 */

import { statSync } from 'node:fs'
import { identifyAgent } from '@leap-chorus/detect'
import type { AgentResumeInfo, AgentSessionInfo, PersistedAgentPane } from './agents.js'

export interface ResumePlan {
  readonly agent: string
  readonly argv: readonly string[]
  /** Two panes with the same key would resume the same conversation; only the first does. */
  readonly dedupeKey: string
}

/** herdr's `validate_resume_argv`: null when the command may be typed, else herdr's message. */
export function resumeArgvError(argv: readonly string[]): string | null {
  const command = argv[0]
  if (command === undefined) return 'resume_argv must not be empty'
  if (argv.length > 64) return 'resume_argv allows at most 64 arguments'
  if (argv.reduce((sum, arg) => sum + Buffer.byteLength(arg), 0) > 8192) return 'resume_argv allows at most 8192 bytes'
  if (argv.some((arg) => /\p{Cc}/u.test(arg))) return 'resume_argv must not contain control characters'
  // Arguments are quoted POSIX-style, which a shell reads differently only around an apostrophe.
  if (argv.some((arg) => arg.includes("'"))) return 'resume_argv must not contain apostrophes'
  if (command.startsWith('-') || !/^[A-Za-z0-9_.-]+$/u.test(command)) return 'resume_argv must start with a plain command name, not a path'
  return null
}

const HERDR_AGENTS = new Set([
  'claude', 'codex', 'copilot', 'devin', 'droid', 'kimi', 'omp', 'mastracode', 'pi', 'hermes', 'opencode', 'qodercli', 'qwen', 'kilo',
  'cursor', 'grok', 'letta'
])

/**
 * herdr's `is_official_agent_source`: only an agent's own integration may name the
 * session to resume. Ours for claude and opencode (`integration/install.ts`) report as
 * `leap-chorus:<agent>`.
 */
export function isOfficialAgentSource(source: string, agent: string): boolean {
  if (source === 'herdr:antigravity_cli') return agent === 'agy'
  if (source === `herdr:${agent}`) return HERDR_AGENTS.has(agent)
  return source === `leap-chorus:${agent}` && (agent === 'claude' || agent === 'opencode')
}

const validSessionValue = (session: AgentSessionInfo): boolean =>
  session.value.length > 0 && !/\p{Cc}/u.test(session.value) &&
  (session.kind === 'id' ? session.value.length <= 512 : session.value.length <= 4096 && session.value.startsWith('/'))

/** herdr's `plan`: the command that reopens a saved session, per agent. */
export function sessionPlan(session: AgentSessionInfo): ResumePlan | null {
  const { source, agent, kind, value } = session
  if (!isOfficialAgentSource(source, agent) || !validSessionValue(session)) return null
  // Only pi and omp name a session by file; everyone else by id.
  if (kind === 'path' && agent !== 'pi' && agent !== 'omp') return null
  let argv: string[]
  switch (agent) {
    case 'claude': argv = ['claude', '--resume', value]; break
    case 'codex': argv = ['codex', 'resume', value]; break
    case 'copilot': argv = ['copilot', `--resume=${value}`]; break
    case 'devin': argv = ['devin', '--resume', value]; break
    case 'droid': argv = ['droid', '--resume', value]; break
    case 'kimi': argv = ['kimi', '--session', value]; break
    case 'mastracode': argv = ['mastracode', '--thread', value]; break
    case 'pi': argv = ['pi', '--session', value]; break
    // omp resumes with `--resume=<id prefix or path>`; it has no `--session`, unlike pi.
    case 'omp': argv = ['omp', `--resume=${value}`]; break
    case 'hermes': argv = ['hermes', '--resume', value]; break
    case 'opencode': argv = ['opencode', '--session', value]; break
    case 'qodercli': argv = ['qodercli', '--resume', value]; break
    case 'qwen': argv = ['qwen', '--resume', value]; break
    case 'kilo': argv = ['kilo', '--session', value]; break
    case 'cursor': argv = ['cursor-agent', '--resume', value]; break
    case 'agy': argv = ['agy', '--conversation', value]; break
    case 'grok': argv = ['grok', '--resume', value]; break
    case 'letta': {
      if (value.startsWith('default:')) {
        const agentId = value.slice('default:'.length)
        if (agentId.length === 0) return null
        argv = ['letta', '--conversation', 'default', '--agent', agentId]
      } else argv = ['letta', '--conversation', value]
      break
    }
    default: return null
  }
  return { agent, argv, dedupeKey: [source, agent, kind === 'id' ? 'Id' : 'Path', value].join('\0') }
}

/**
 * herdr's `ReportedAgentResume::plan`. The same command can name different sessions in
 * different directories (`agent --continue`), so the directory is part of its identity.
 */
export function reportedPlan(resume: AgentResumeInfo, cwd: string): ResumePlan | null {
  if (resumeArgvError(resume.argv) !== null) return null
  return { agent: resume.agent, argv: resume.argv, dedupeKey: [resume.source, resume.agent, cwd, 'argv', ...resume.argv].join('\0') }
}

/** herdr's `pane_restore_startup`: a reported resume command wins over the session's. */
export function planFor(saved: PersistedAgentPane, cwd: string): ResumePlan | null {
  if (saved.agentResume !== undefined) {
    const plan = reportedPlan(saved.agentResume, cwd)
    if (plan !== null) return plan
  }
  return saved.agentSession === undefined ? null : sessionPlan(saved.agentSession)
}

/**
 * Would the saved `herdrAgents` section resume an agent in this pane? The runtime asks
 * before it seeds a restored pane with its saved history: herdr leaves the history out
 * where the agent's own resume brings the conversation back.
 */
export function savedPaneResumes(section: unknown, paneId: string, cwd: string): boolean {
  if (typeof section !== 'object' || section === null) return false
  const panes = (section as { panes?: unknown }).panes
  if (typeof panes !== 'object' || panes === null) return false
  const saved = (panes as Record<string, unknown>)[paneId]
  if (typeof saved !== 'object' || saved === null) return false
  try {
    return planFor(saved as PersistedAgentPane, cwd) !== null
  } catch {
    return false
  }
}

/** herdr's `shell_quote`: bare when every byte is plainly safe, else single-quoted. */
function shellQuote(value: string): string {
  if (value.length === 0) return "''"
  if (/^[A-Za-z0-9_\-./:@%+=]+$/u.test(value)) return value
  return `'${value.replace(/'/gu, `'\\''`)}'`
}

/** herdr's `shell_command_from_argv`. */
export function shellCommand(argv: readonly string[]): string {
  return argv.map(shellQuote).join(' ')
}

export interface RestoredPane {
  readonly paneId: string
  readonly cwd: string
  readonly saved: PersistedAgentPane
}

export interface ResumeStart {
  readonly paneId: string
  readonly plan: ResumePlan
  /** The name and kind to restore as a managed launch, when both were saved (herdr's rule). */
  readonly managed: { readonly name: string; readonly kind: string } | null
}

/**
 * Which restored panes resume, in the order given: the first pane per session gets the
 * plan; a later pane naming the same session is a duplicate and resumes nothing.
 */
export function planResumes(panes: readonly RestoredPane[]): { starts: ResumeStart[]; duplicates: string[] } {
  const seen = new Set<string>()
  const starts: ResumeStart[] = []
  const duplicates: string[] = []
  for (const pane of panes) {
    const plan = planFor(pane.saved, pane.cwd)
    if (plan === null) continue
    if (seen.has(plan.dedupeKey)) {
      duplicates.push(pane.paneId)
      continue
    }
    seen.add(plan.dedupeKey)
    const kind = pane.saved.managedAgentKind === undefined ? undefined : identifyAgent(pane.saved.managedAgentKind)?.id
    starts.push({
      paneId: pane.paneId,
      plan,
      managed: pane.saved.agentName !== undefined && kind !== undefined && kind === pane.saved.managedAgentKind ? { name: pane.saved.agentName, kind } : null
    })
  }
  return { starts, duplicates }
}

/**
 * herdr's `start_pending_agent_resumes`: the first agent starts at once, each next one
 * `delayMs` later (0 means no spacing). `start` types the command; a pane whose saved
 * directory is gone is skipped. Returns a function that cancels what has not started.
 */
export function runResumes(starts: readonly ResumeStart[], delayMs: number, cwdOf: (paneId: string) => string | null, start: (entry: ResumeStart, command: string) => void): () => void {
  const timers: NodeJS.Timeout[] = []
  let cancelled = false
  const run = (index: number): void => {
    if (cancelled) return
    const entry = starts[index]
    if (entry === undefined) return
    const cwd = cwdOf(entry.paneId)
    let usable = false
    try {
      usable = cwd !== null && statSync(cwd).isDirectory()
    } catch {
      usable = false
    }
    // herdr: "Saved directory is unavailable"; the pane keeps its shell and resumes nothing.
    if (usable) start(entry, shellCommand(entry.plan.argv))
    if (index + 1 >= starts.length) return
    if (delayMs <= 0 || !usable) {
      run(index + 1)
      return
    }
    const timer = setTimeout(() => run(index + 1), delayMs)
    timer.unref()
    timers.push(timer)
  }
  run(0)
  return () => {
    cancelled = true
    for (const timer of timers) clearTimeout(timer)
  }
}
