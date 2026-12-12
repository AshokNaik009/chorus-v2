/**
 * The herdr-compatible socket: herdr's own wire, next to ours.
 *
 * Newline-delimited JSON, `{"id": "...", "method": "...", "params": {...}}` in and
 * `{"id": "...", "result": {...}}` or `{"id": "...", "error": {"code", "message"}}`
 * out, with no handshake (herdr's `src/api/server.rs`). Its path is exported to every
 * pane as `HERDR_SOCKET_PATH`, so herdr's CLI, its agent skill, its plugins and tools
 * written against it (the filetree mod's `herdr pane split`) reach this daemon.
 *
 * Our own protocol (`socket.ts`) is unchanged: the TUI keeps its handshake, numeric
 * ids and camelCase. Two front doors, one session model.
 */
import { chmodSync, existsSync, unlinkSync } from 'node:fs'
import { createServer, type Server, type Socket } from 'node:net'
import { createFrameDecoder, encodeFrame } from '@leap-chorus/protocol'
import { RequestError } from '../rpc/params.js'
import { METHODS, type HerdrContext, type HerdrHost } from './methods.js'
import { bindPublicIds } from './ids.js'
import { AgentBook, DEFAULT_AGENT_START_TIMEOUT_MS, type PersistedAgentPane } from './agents.js'
import { planResumes, runResumes } from './agent-resume.js'
import { bookEvents, EventHub } from './events.js'
import { areaOf } from './layout.js'
import { Snapshot } from './shapes.js'
import { Streams } from './streams.js'

export class HerdrApiServer {
  private readonly sockets = new Set<Socket>()
  readonly hub = new EventHub()
  private readonly streams: Streams
  private readonly context: HerdrContext
  private readonly agents = new AgentBook()

  private constructor(
    readonly socketPath: string,
    private readonly server: Server,
    host: HerdrHost
  ) {
    this.context = {
      ...host,
      socketPath,
      agents: this.agents,
      notify: (change) => this.notify(change),
      persist: () => this.persistBook(),
      emit: (event) => this.hub.push(event),
      events: this.hub
    }
    // Public ids (`w1:p3`) are this session's numbers; see `ids.ts`.
    bindPublicIds(host.model.runtime.publicIds)
    this.streams = new Streams(this.context, this.hub)
    // herdr saves agent names, sessions, resume commands and worktree membership with
    // its session; ours ride in the session file as the `herdrAgents` section.
    const runtime = host.model.runtime
    const saved = runtime.persistedSection('herdrAgents', () => this.agents.serialize(runtime.snapshot()))
    const restored = this.agents.restore(saved, runtime.snapshot())
    this.resumeRestored(restored)
    this.savedBook = JSON.stringify(this.agents.serialize(runtime.snapshot()))
    // Codex's prompt-ready signal is on its screen (`codexPromptReady`).
    this.agents.screenOf = (pane) => runtime.detectionInputFor(pane.paneId)?.screen ?? null
    this.agents.reportedSessionOf = (pane) => runtime.state.panes.get(pane.paneId)?.agentSessionId ?? null
    // The baseline the first change is compared with.
    this.agents.observe(host.model.runtime.snapshot())
    this.hub.observe(this.snapshot())
    // A launch deadline or a metadata expiry passed: reconcile as for a model change.
    this.agents.onWake = () => this.modelChanged()
    server.on('connection', (socket) => this.accept(socket))
  }

  private snapshot(): Snapshot {
    return new Snapshot(this.context.model.runtime.snapshot(), this.agents)
  }

  /** Cancels the agent resumes that have not started yet. */
  private cancelResumes: (() => void) | null = null

  /**
   * herdr's restore pass for agents: each restored pane whose saved session or resume
   * command yields a plan gets that command typed into its new shell, one session per
   * pane, `session.startup_per_agent_delay_ms` apart. A saved name comes back with the
   * managed launch that resumes it.
   */
  private resumeRestored(restored: ReadonlyMap<string, PersistedAgentPane>): void {
    const config = this.context.sessionConfig?.()
    if (config === undefined || !config.resumeAgentsOnRestore || restored.size === 0) return
    const runtime = this.context.model.runtime
    const state = runtime.snapshot()
    // herdr restores in workspace, tab, pane order; the first pane per session wins.
    const ordered = new Snapshot(state, this.agents).workspaces()
      .flatMap((workspace) => new Snapshot(state, this.agents).panesOf(workspace.workspaceId))
      .flatMap((pane) => {
        const savedPane = restored.get(pane.paneId)
        return savedPane === undefined ? [] : [{ paneId: pane.paneId, cwd: pane.cwd, saved: savedPane }]
      })
    const { starts, duplicates } = planResumes(ordered)
    for (const paneId of duplicates) {
      const pane = state.panes.find((candidate) => candidate.paneId === paneId)
      if (pane !== undefined) this.agents.clearSaved(pane)
    }
    this.cancelResumes = runResumes(
      starts,
      config.startupPerAgentDelayMs,
      (paneId) => runtime.snapshot().panes.find((candidate) => candidate.paneId === paneId)?.cwd ?? null,
      (entry, command) => {
        const pane = runtime.snapshot().panes.find((candidate) => candidate.paneId === entry.paneId)
        const live = pane === undefined || pane.sessionId === null ? undefined : this.context.model.sessions.get(pane.sessionId)
        if (pane === undefined || live === undefined || !live.alive) return
        // As herdr does: the command and Enter, into the shell that was just started.
        live.write(Buffer.from(`${command}\r`, 'utf8'))
        if (entry.managed !== null) {
          this.agents.beginManaged(pane, entry.managed.name, entry.managed.kind, DEFAULT_AGENT_START_TIMEOUT_MS)
          this.notify({ panes: [pane.paneId] })
        }
      }
    )
  }

  /** The book's saved part as last written, to ask for a write only when it changes. */
  private savedBook = ''

  /** Ask for the session file to be written when what the book saves has changed. */
  private persistBook(): void {
    const runtime = this.context.model.runtime
    const next = JSON.stringify(this.agents.serialize(runtime.snapshot()))
    if (next === this.savedBook) return
    this.savedBook = next
    runtime.requestPersist()
  }

  /** The session model changed: derive herdr's events, then re-check the waits. */
  modelChanged(): void {
    const changed = this.agents.observe(this.context.model.runtime.snapshot())
    this.persistBook()
    const snapshot = this.snapshot()
    this.hub.observe(snapshot, areaOf(this.context.model))
    for (const event of bookEvents(snapshot, changed)) this.hub.push(event)
    this.streams.modelChanged()
  }

  /** A change only the agent book holds (a name, metadata, tokens). */
  private notify(change: { panes?: readonly string[]; workspaces?: readonly string[] }): void {
    this.persistBook()
    for (const event of bookEvents(this.snapshot(), change)) this.hub.push(event)
    this.streams.modelChanged()
  }

  /** A pane produced output: re-check output waits and subscriptions. */
  paneOutput(): void {
    // Output arrives in many small chunks; one re-check per 50 ms reaches the same
    // answers (herdr polls on a timer) without reading a pane per chunk.
    if (this.outputTimer !== null) return
    this.outputTimer = setTimeout(() => {
      this.outputTimer = null
      this.streams.paneOutput()
    }, 50)
    this.outputTimer.unref()
  }
  private outputTimer: NodeJS.Timeout | null = null

  static async start(socketPath: string, context: HerdrHost): Promise<HerdrApiServer> {
    // The daemon's instance lock is already held, so a file here is a crash leftover.
    if (existsSync(socketPath)) unlinkSync(socketPath)
    const server = createServer()
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject)
      server.listen(socketPath, () => {
        server.off('error', reject)
        resolve()
      })
    })
    if (process.platform !== 'win32') chmodSync(socketPath, 0o600)
    return new HerdrApiServer(socketPath, server, context)
  }

  async close(): Promise<void> {
    this.cancelResumes?.()
    this.agents.dispose()
    if (this.outputTimer !== null) clearTimeout(this.outputTimer)
    for (const socket of this.sockets) socket.destroy()
    await new Promise<void>((resolve) => this.server.close(() => resolve()))
    if (existsSync(this.socketPath)) unlinkSync(this.socketPath)
  }

  private accept(socket: Socket): void {
    this.sockets.add(socket)
    socket.on('close', () => this.sockets.delete(socket))
    socket.on('error', () => socket.destroy())
    const decoder = createFrameDecoder({
      onMessage: (message) => void this.handle(socket, message),
      onError: (error) => this.reply(socket, { id: '', error: { code: 'invalid_request', message: `invalid request: ${error.message}` } })
    })
    socket.on('data', (chunk: Buffer) => decoder.push(chunk))
  }

  private async handle(socket: Socket, message: unknown): Promise<void> {
    const request = message as { id?: unknown; method?: unknown; params?: unknown }
    // herdr correlates only string ids; anything else is answered uncorrelated.
    const id = typeof request?.id === 'string' ? request.id : ''
    if (typeof request?.id !== 'string' || typeof request.method !== 'string') {
      this.reply(socket, { id, error: { code: 'invalid_request', message: 'invalid request: expected string `id` and `method`' } })
      return
    }
    if (request.method === 'events.subscribe') {
      this.streams.subscribe(socket, id, (request.params ?? {}) as Record<string, unknown>)
      return
    }
    const streaming = STREAMING[request.method]
    let handler = METHODS[request.method]
    if (streaming !== undefined) {
      const abort = new AbortController()
      socket.once('close', () => abort.abort())
      handler = (_: HerdrContext, params: Record<string, unknown>) => streaming(this.streams, params, abort.signal)
    }
    if (handler === undefined) {
      this.reply(socket, { id, error: { code: 'unknown_method', message: `unknown method: ${request.method}` } })
      return
    }
    const params = request.params === undefined || request.params === null ? {} : request.params
    if (typeof params !== 'object' || Array.isArray(params)) {
      this.reply(socket, { id, error: { code: 'invalid_request', message: 'invalid request: `params` must be an object' } })
      return
    }
    try {
      const result = await handler(this.context, params as Record<string, unknown>, id)
      this.reply(socket, { id, result })
    } catch (error) {
      this.reply(socket, { id, error: herdrError(error) })
    }
  }

  /** Run one herdr method in-process, for our own protocol's `command.invoke` and `pane.clear`. */
  async call(method: string, params: Record<string, unknown>): Promise<unknown> {
    const handler = METHODS[method]
    if (handler === undefined) throw new Error(`unknown method: ${method}`)
    return handler(this.context, params, `internal:${method}`)
  }

  /** One herdr method in-process, answering herdr's error shape instead of throwing. */
  async callResult(method: string, params: Record<string, unknown>): Promise<{ ok: true; result: unknown } | { ok: false; error: { code: string; message: string } }> {
    try {
      return { ok: true, result: await this.call(method, params) }
    } catch (error) {
      return { ok: false, error: herdrError(error) }
    }
  }

  /** herdr's `Workspace.worktree_space`, for the native `state.get`. */
  worktreeOf(workspaceId: string): { key: string; linked: boolean } | null {
    const membership = this.agents.worktreeOf(workspaceId)
    return membership === null ? null : { key: membership.repo_key, linked: membership.is_linked_worktree }
  }

  private reply(socket: Socket, response: unknown): void {
    if (!socket.destroyed) socket.write(encodeFrame(response))
  }
}

/** Methods that answer once, later: they hold the request until a condition holds. */
const STREAMING: Readonly<Record<string, (streams: Streams, params: Record<string, unknown>, signal: AbortSignal) => Promise<{ type: string } & Record<string, unknown>>>> = {
  'events.wait': (streams, params, signal) => streams.eventsWait(params, signal),
  'pane.wait_for_output': (streams, params, signal) => streams.paneWaitForOutput(params, signal),
  'agent.wait': (streams, params, signal) => streams.agentWait(params, signal),
  'agent.prompt': (streams, params, signal) => streams.agentPrompt(params, signal)
}

/** Our internal codes carry a `leap_chorus_` prefix; herdr's are the bare names. */
function herdrError(error: unknown): { code: string; message: string } {
  if (error instanceof RequestError) return { code: error.code.replace(/^leap_chorus_/u, ''), message: error.message }
  return { code: 'internal_error', message: error instanceof Error ? error.message : String(error) }
}
