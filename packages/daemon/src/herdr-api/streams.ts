/**
 * herdr's long-lived requests: `events.subscribe` and the three waits.
 *
 * A subscription keeps its connection: the first line acknowledges it
 * (`subscription_started`, on the request's id) and later lines are pushed events,
 * lifecycle ones as `{event: "pane_created", data: {type, …}}` and the three per-pane
 * ones as `{event: "pane.agent_status_changed", data: {…}}` with untagged data
 * (herdr's `src/api/subscriptions.rs`). Every entry is validated before any is
 * started; one bad entry rejects the request and closes the connection.
 *
 * The waits answer once: `events.wait` → `wait_matched`, `pane.wait_for_output` →
 * `output_matched`, `agent.wait` → `agent_info`, or `timeout` when `timeout_ms` passes.
 * herdr polls; we re-check on every model change and every pane output, which reaches
 * the same answers without a timer.
 */
import type { Socket } from 'node:net'
import { encodeFrame } from '@leap-chorus/protocol'
import { RequestError } from '../rpc/params.js'
import type { EventEnvelope, EventHub } from './events.js'
import { MAX_EVENTS } from './events.js'
import { resolvePaneId } from './ids.js'
import { readPane, type HerdrContext } from './methods.js'
import { Snapshot, type AgentStatus } from './shapes.js'
import { agentInfoFor, resolveAgentTarget, submitPrompt, validatePrompt } from './agent-api.js'

/** herdr's `AGENT_PROMPT_EFFECT_TIMEOUT_MS`. */
const PROMPT_EFFECT_TIMEOUT_MS = 5_000

/** herdr's `agent_wait_statuses`: the given states, or idle, done, blocked. */
function untilOf(raw: unknown): AgentStatus[] {
  if (!Array.isArray(raw) || raw.length === 0) return ['idle', 'done', 'blocked']
  return raw.map((value) => {
    if (!STATUSES.includes(value as AgentStatus)) throw new RequestError('invalid_request', `unknown status ${String(value)}`)
    return value as AgentStatus
  })
}

type Params = Record<string, unknown>
const LIFECYCLE = new Set([
  'workspace.created', 'workspace.updated', 'workspace.metadata_updated', 'workspace.renamed', 'workspace.moved',
  'workspace.reordered', 'workspace.closed', 'workspace.focused', 'worktree.created', 'worktree.opened',
  'worktree.removed', 'tab.created', 'tab.closed', 'tab.focused', 'tab.renamed', 'tab.moved', 'pane.created',
  'pane.closed', 'pane.updated', 'pane.focused', 'pane.moved', 'pane.exited', 'pane.agent_detected', 'layout.updated'
])
const STATUSES: readonly AgentStatus[] = ['idle', 'working', 'blocked', 'done', 'unknown']

/** Something that is re-checked whenever the model or a pane's output changes. */
interface Watcher {
  check(trigger: 'model' | 'output'): void
}

export class Streams {
  private readonly watchers = new Set<Watcher>()

  constructor(
    private readonly context: HerdrContext,
    private readonly hub: EventHub
  ) {}

  /** The model changed: lifecycle events were derived already; re-check the waits. */
  modelChanged(): void {
    for (const watcher of [...this.watchers]) watcher.check('model')
  }

  paneOutput(): void {
    for (const watcher of [...this.watchers]) watcher.check('output')
  }

  // ---- events.subscribe -----------------------------------------------------------

  subscribe(socket: Socket, id: string, params: Params): void {
    const raw = params['subscriptions']
    let entries: (Watcher & { start(): void; stop(): void })[]
    try {
      if (!Array.isArray(raw) || raw.length === 0) throw new RequestError('invalid_request', '`subscriptions` must be a non-empty array')
      entries = raw.map((entry) => this.entry(socket, entry as Params))
    } catch (error) {
      write(socket, { id, error: toError(error) })
      socket.end()
      return
    }
    write(socket, { id, result: { type: 'subscription_started' } })
    for (const entry of entries) entry.start()
    const lost = (): void => {
      write(socket, { id, error: { code: 'events_lost', message: `subscriber fell more than ${MAX_EVENTS} events behind` } })
      socket.destroy()
    }
    // A reader that stops reading lets the socket buffer grow; past roughly the
    // retained history, herdr gives up on it rather than buffering without bound.
    const unlisten = this.hub.listen(() => {
      if (socket.writableLength > MAX_EVENTS * 4096) lost()
    })
    socket.once('close', () => {
      unlisten()
      for (const entry of entries) entry.stop()
    })
  }

  private entry(socket: Socket, entry: Params): Watcher & { start(): void; stop(): void } {
    const type = entry['type']
    if (typeof type !== 'string') throw new RequestError('invalid_request', 'subscription entry needs a `type`')
    const push = (event: unknown): void => write(socket, event)

    if (LIFECYCLE.has(type)) {
      const kind = type.replace('.', '_')
      let unlisten: (() => void) | null = null
      return {
        check: () => {},
        start: () => { unlisten = this.hub.listen((_, event) => { if (event.event === kind) push(event) }) },
        stop: () => unlisten?.()
      }
    }

    const paneRaw = entry['pane_id']
    if (typeof paneRaw !== 'string') throw new RequestError('invalid_request', `\`${type}\` needs a \`pane_id\``)
    const paneId = resolvePaneId(this.context.model.runtime.snapshot(), paneRaw)
    const add = (watcher: Watcher) => ({
      ...watcher,
      start: () => { this.watchers.add(watcher); watcher.check('model') },
      stop: () => { this.watchers.delete(watcher) }
    })

    if (type === 'pane.agent_status_changed') {
      const wanted = entry['agent_status']
      if (wanted !== undefined && wanted !== null && !STATUSES.includes(wanted as AgentStatus)) {
        throw new RequestError('invalid_request', `unknown agent_status ${String(wanted)}`)
      }
      const first = this.paneInfo(paneId)
      let last = `${first?.agent_status}|${first?.agent}|${first?.title}`
      // herdr sends the current state once, only when it already is the wanted one.
      let initial = wanted !== undefined && wanted !== null && first?.agent_status === wanted
      return add({
        check: () => {
          const info = this.paneInfo(paneId)
          if (info === undefined) return
          const now = `${info.agent_status}|${info.agent}|${info.title}`
          if (!initial && now === last) return
          initial = false
          last = now
          if (wanted !== undefined && wanted !== null && info.agent_status !== wanted) return
          push({ event: 'pane.agent_status_changed', data: {
            pane_id: info.pane_id, workspace_id: info.workspace_id, agent_status: info.agent_status,
            agent: info.agent, title: info.title,
            ...(info.display_agent === undefined ? {} : { display_agent: info.display_agent }),
            ...(info.state_labels === undefined ? {} : { state_labels: info.state_labels })
          } })
        }
      })
    }

    if (type === 'pane.scroll_changed') {
      let last = ''
      return add({
        check: () => {
          const scroll = this.scroll(paneId)
          if (scroll === null) return
          const now = JSON.stringify(scroll)
          if (now === last) return
          const first = last === ''
          last = now
          if (first) return
          const info = this.paneInfo(paneId)
          if (info !== undefined) push({ event: 'pane.scroll_changed', data: { pane_id: info.pane_id, workspace_id: info.workspace_id, scroll } })
        }
      })
    }

    if (type === 'pane.output_matched') {
      const matcher = outputMatcher(entry['match'])
      const source = sourceOf(entry['source'])
      let matching = false
      return add({
        check: () => {
          const result = this.matchOutput(paneId, source, matcher, entry['lines'])
          if (result === null) {
            matching = false
            return
          }
          // herdr reports the transition into matching, not every read that matches.
          if (matching) return
          matching = true
          push({ event: 'pane.output_matched', data: { pane_id: result.read['pane_id'], matched_line: result.line, read: result.read } })
        }
      })
    }
    throw new RequestError('invalid_request', `unknown subscription type ${type}`)
  }

  // ---- waits ----------------------------------------------------------------------

  /** Resolve when `probe` answers, or reject with `timeout`. */
  private wait<T>(timeoutMs: unknown, probe: () => T | null, signal?: AbortSignal): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      let timer: NodeJS.Timeout | null = null
      const watcher: Watcher = {
        check: () => {
          let value: T | null
          try {
            value = probe()
          } catch (error) {
            finish()
            reject(error)
            return
          }
          if (value === null) return
          finish()
          resolve(value)
        }
      }
      const finish = (): void => {
        this.watchers.delete(watcher)
        if (timer !== null) clearTimeout(timer)
        signal?.removeEventListener('abort', abandon)
      }
      // The caller hung up: nobody is left to answer.
      const abandon = (): void => {
        finish()
        reject(new RequestError('cancelled', 'caller disconnected'))
      }
      signal?.addEventListener('abort', abandon, { once: true })
      this.watchers.add(watcher)
      if (typeof timeoutMs === 'number' && Number.isFinite(timeoutMs) && timeoutMs >= 0) {
        timer = setTimeout(() => {
          finish()
          reject(new RequestError('timeout', 'timed out waiting'))
        }, timeoutMs)
      }
      watcher.check('model')
    })
  }

  async eventsWait(params: Params, signal?: AbortSignal): Promise<{ type: string } & Record<string, unknown>> {
    const match = params['match_event']
    if (typeof match !== 'object' || match === null || typeof (match as Params)['event'] !== 'string') {
      throw new RequestError('invalid_request', '`match_event.event` is required')
    }
    const wanted = match as Params
    // Events are pushed, not polled: listen to the hub for the first one that matches.
    return await new Promise((resolve, reject) => {
      let timer: NodeJS.Timeout | null = null
      const unlisten = this.hub.listen((_, event) => {
        if (!eventMatches(event, wanted)) return
        unlisten()
        if (timer !== null) clearTimeout(timer)
        resolve({ type: 'wait_matched', event })
      })
      signal?.addEventListener('abort', () => {
        unlisten()
        if (timer !== null) clearTimeout(timer)
        reject(new RequestError('cancelled', 'caller disconnected'))
      }, { once: true })
      const timeout = params['timeout_ms']
      if (typeof timeout === 'number' && timeout >= 0) {
        timer = setTimeout(() => {
          unlisten()
          reject(new RequestError('timeout', 'timed out waiting for event'))
        }, timeout)
      }
    })
  }

  async paneWaitForOutput(params: Params, signal?: AbortSignal): Promise<{ type: string } & Record<string, unknown>> {
    const raw = params['pane_id']
    if (typeof raw !== 'string') throw new RequestError('invalid_request', 'missing field `pane_id`')
    const paneId = resolvePaneId(this.context.model.runtime.snapshot(), raw)
    const matcher = outputMatcher(params['match'])
    const source = sourceOf(params['source'])
    const found = await this.wait(params['timeout_ms'], () => this.matchOutput(paneId, source, matcher, params['lines']), signal)
    return { type: 'output_matched', pane_id: found.read['pane_id'], revision: found.read['revision'], matched_line: found.line, read: found.read }
  }

  async agentWait(params: Params, signal?: AbortSignal): Promise<{ type: string } & Record<string, unknown>> {
    const target = params['target']
    if (typeof target !== 'string') throw new RequestError('invalid_request', 'missing field `target`')
    // herdr's `resolve_agent_target`: a pane hosting an agent, or a unique agent name.
    const paneId = resolveAgentTarget(this.context, target).paneId
    const until = untilOf(params['until'])
    // Pinned to the terminal that runs the agent now: a replacement does not count.
    const terminal = this.paneInfo(paneId)?.terminal_id
    return await this.wait(params['timeout_ms'], () => {
      const info = this.paneInfo(paneId)
      if (info === undefined || info.agent === null || info.terminal_id !== terminal) {
        throw new RequestError('agent_not_running', 'agent is no longer running in the target pane')
      }
      return until.includes(info.agent_status) ? { type: 'agent_info', agent: agentInfoFor(this.context, paneId) } : null
    }, signal)
  }

  /**
   * `agent.prompt` (herdr's `handle_deferred_agent_api_request` and, with `wait`,
   * `src/api/wait.rs` `prompt_agent`): write the text, Enter after 300 ms, answer
   * `agent_prompted`. With `wait`, a prompt sent to an agent that was not already
   * working must show `working` or `blocked` within 5 s (`agent_prompt_stalled`), then
   * the first of the `until` states (default idle, done, blocked) answers.
   */
  async agentPrompt(params: Params, signal?: AbortSignal): Promise<{ type: string } & Record<string, unknown>> {
    const waitRaw = params['wait']
    const wait = waitRaw === undefined || waitRaw === null ? null : (waitRaw as Params)
    if (wait !== null && (typeof waitRaw !== 'object' || Array.isArray(waitRaw))) throw new RequestError('invalid_request', '`wait` must be an object')
    const until = untilOf(wait?.['until'])
    const totalMs = wait?.['timeout_ms']
    if (totalMs !== undefined && totalMs !== null && (typeof totalMs !== 'number' || totalMs < 0)) throw new RequestError('invalid_request', '`timeout_ms` must be a non-negative integer')
    const started = Date.now()
    const remaining = (): number | null => (typeof totalMs === 'number' ? Math.max(0, totalMs - (Date.now() - started)) : null)

    const { pane, text, agent: before } = validatePrompt(this.context, params)
    try {
      await submitPrompt(this.context, pane, text)
    } catch (error) {
      if (error instanceof RequestError) throw error
      throw new RequestError('agent_prompt_failed', error instanceof Error ? error.message : String(error))
    }
    if (wait === null) return { type: 'agent_prompted', agent: before }

    const current = () => agentInfoFor(this.context, pane.paneId)
    const prompted = current()
    if (prompted === undefined || prompted['terminal_id'] !== before['terminal_id'] || (before['name'] !== undefined && prompted['name'] !== before['name'])) {
      throw new RequestError('agent_not_running', 'agent is no longer running in the target pane')
    }
    const pinned = (): Record<string, unknown> => {
      const info = current()
      if (info === undefined || info['agent'] === null || info['terminal_id'] !== before['terminal_id']) {
        throw new RequestError('agent_not_running', 'agent is no longer running in the target pane')
      }
      return info
    }
    let latest = prompted
    const active = (status: unknown): boolean => status === 'working' || status === 'blocked'
    if (!(before['agent_status'] === 'working' || active(prompted['agent_status']))) {
      const left = remaining()
      const gateMs = left !== null && left <= PROMPT_EFFECT_TIMEOUT_MS ? left : PROMPT_EFFECT_TIMEOUT_MS
      const baseline = Number(prompted['state_change_seq'])
      try {
        latest = await this.wait(gateMs, () => {
          const info = pinned()
          return active(info['agent_status']) && Number(info['state_change_seq']) > baseline ? info : null
        }, signal)
      } catch (error) {
        if (!(error instanceof RequestError) || error.code !== 'timeout') throw error
        if (left !== null && left <= PROMPT_EFFECT_TIMEOUT_MS) throw new RequestError('timeout', 'timed out waiting for agent status')
        throw new RequestError('agent_prompt_stalled', `agent prompt produced no observed working or blocked state within ${PROMPT_EFFECT_TIMEOUT_MS} ms; current status is ${String(current()?.['agent_status'] ?? 'unknown')}`)
      }
    }
    if (until.includes(latest['agent_status'] as AgentStatus)) return { type: 'agent_prompted', agent: latest }
    try {
      const settled = await this.wait(remaining(), () => {
        const info = pinned()
        return until.includes(info['agent_status'] as AgentStatus) ? info : null
      }, signal)
      return { type: 'agent_prompted', agent: settled }
    } catch (error) {
      if (error instanceof RequestError && error.code === 'timeout') throw new RequestError('timeout', 'timed out waiting for agent status')
      throw error
    }
  }

  // ---- helpers --------------------------------------------------------------------

  private paneInfo(paneId: string) {
    const snapshot = new Snapshot(this.context.model.runtime.snapshot(), this.context.agents)
    const pane = snapshot.pane(paneId)
    return pane === undefined || snapshot.tabFor(paneId) === undefined ? undefined : snapshot.paneInfo(pane)
  }

  private scroll(paneId: string): { offset_from_bottom: number; max_offset_from_bottom: number; viewport_rows: number } | null {
    const pane = this.context.model.runtime.state.panes.get(paneId)
    const session = pane?.sessionId === null || pane?.sessionId === undefined ? undefined : this.context.model.sessions.get(pane.sessionId)
    if (pane === undefined || session === undefined) return null
    const rows = session.info().rows
    return {
      offset_from_bottom: pane.scrollOffset,
      max_offset_from_bottom: Math.max(0, session.textLines().length - rows),
      viewport_rows: rows
    }
  }

  private matchOutput(paneId: string, source: string, matcher: (line: string) => boolean, lines: unknown) {
    const result = readPane(this.context, { pane_id: paneId, source, ...(typeof lines === 'number' ? { lines } : {}) })
    const read = result['read'] as Record<string, unknown>
    const line = String(read['text']).split('\n').find(matcher)
    return line === undefined ? null : { line, read }
  }
}

function outputMatcher(raw: unknown): (line: string) => boolean {
  const match = raw as Params | null | undefined
  const kind = match?.['type']
  const value = match?.['value']
  if (typeof value !== 'string') throw new RequestError('invalid_request', '`match.value` is required')
  if (kind === 'substring') return (line) => line.includes(value)
  if (kind === 'regex') {
    let re: RegExp
    try {
      re = new RegExp(value, 'u')
    } catch (error) {
      throw new RequestError('invalid_regex', error instanceof Error ? error.message : String(error))
    }
    return (line) => re.test(line)
  }
  throw new RequestError('invalid_request', '`match.type` must be substring or regex')
}

function sourceOf(raw: unknown): string {
  if (raw === 'visible' || raw === 'recent' || raw === 'recent_unwrapped' || raw === 'detection') return raw
  throw new RequestError('invalid_request', '`source` must be visible, recent, recent_unwrapped or detection')
}

/** herdr's `EventMatch`: the event kind, and every other field given must be equal. */
function eventMatches(event: EventEnvelope, match: Params): boolean {
  if (event.event !== match['event']) return false
  for (const [key, value] of Object.entries(match)) {
    if (key === 'event' || value === null || value === undefined) continue
    const actual = event.data[key] ?? nested(event.data, key)
    if (actual !== value) return false
  }
  return true
}

/** `workspace_id` on `pane_created` lives in `data.pane.workspace_id`. */
function nested(data: Record<string, unknown>, key: string): unknown {
  for (const inner of Object.values(data)) {
    if (typeof inner === 'object' && inner !== null && key in inner) return (inner as Params)[key]
  }
  return undefined
}

function write(socket: Socket, message: unknown): void {
  if (!socket.destroyed) socket.write(encodeFrame(message))
}

function toError(error: unknown): { code: string; message: string } {
  if (error instanceof RequestError) return { code: error.code.replace(/^leap_chorus_/u, ''), message: error.message }
  return { code: 'internal_error', message: error instanceof Error ? error.message : String(error) }
}
