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
import { METHODS, type HerdrContext } from './methods.js'

export class HerdrApiServer {
  private readonly sockets = new Set<Socket>()

  private constructor(
    readonly socketPath: string,
    private readonly server: Server,
    private readonly context: HerdrContext
  ) {
    server.on('connection', (socket) => this.accept(socket))
  }

  static async start(socketPath: string, context: HerdrContext): Promise<HerdrApiServer> {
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
    const handler = METHODS[request.method]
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
      const result = await handler(this.context, params as Record<string, unknown>)
      this.reply(socket, { id, result })
    } catch (error) {
      this.reply(socket, { id, error: herdrError(error) })
    }
  }

  private reply(socket: Socket, response: unknown): void {
    if (!socket.destroyed) socket.write(encodeFrame(response))
  }
}

/** Our internal codes carry a `leap_chorus_` prefix; herdr's are the bare names. */
function herdrError(error: unknown): { code: string; message: string } {
  if (error instanceof RequestError) return { code: error.code.replace(/^leap_chorus_/u, ''), message: error.message }
  return { code: 'internal_error', message: error instanceof Error ? error.message : String(error) }
}
