/**
 * Shared pieces of herdr's local CLI commands (`herdr-cli-local.ts`).
 *
 * herdr's `src/cli.rs`: `print_response` puts the envelope on stdout (exit 0) or, when
 * it carries an error, on stderr (exit 1); usage errors exit 2 without connecting.
 */
import { existsSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { resolveDataRoot } from '@leap-chorus/daemon'
import { sendHerdrRequest, transportError } from '../herdr-cli.js'
import type { HerdrCliContext } from '../herdr-cli.js'

export const out = (text: string): void => {
  process.stdout.write(text)
}
export const err = (text: string): void => {
  process.stderr.write(text)
}

/** herdr's `print_response`. */
export function printResponse(response: unknown): number {
  if (typeof response === 'object' && response !== null && 'error' in response) {
    err(`${JSON.stringify(response)}\n`)
    return 1
  }
  out(`${JSON.stringify(response)}\n`)
  return 0
}

export type Envelope = { id?: string; result?: Record<string, unknown>; error?: { code: string; message: string } }

/** One request; a dead socket answers herdr's `server_not_running` envelope, flagged `down`. */
export async function request(
  context: HerdrCliContext,
  id: string,
  method: string,
  params: Record<string, unknown> = {},
  timeoutMs: number | null = 30_000
): Promise<{ response: Envelope; down: boolean }> {
  try {
    return { response: (await sendHerdrRequest(context.socket, { id, method, params }, timeoutMs)) as Envelope, down: false }
  } catch (error) {
    const response = transportError(id, context.socket, context.env, error)
    return { response, down: response.error.code === 'server_not_running' }
  }
}

export const isHelp = (arg: string | undefined): boolean => arg === 'help' || arg === '--help' || arg === '-h'

/** The data root a plugin store lives under: the explicit one, else the default. */
export function pluginRoot(context: HerdrCliContext): string {
  return context.dataRoot ?? resolveDataRoot(context.env)
}

/**
 * A file under the repo's `assets/`, found by walking up from this module, as
 * `sound.ts` finds `assets/sounds`: the source tree, `dist/`, the bundle and the
 * tarball's `lib/` all have it at or above the running file.
 */
export function assetPath(...parts: string[]): string | null {
  let here = dirname(fileURLToPath(import.meta.url))
  for (let depth = 0; depth < 8; depth++) {
    const candidate = join(here, 'assets', ...parts)
    if (existsSync(candidate)) return candidate
    const parent = dirname(here)
    if (parent === here) break
    here = parent
  }
  return null
}
