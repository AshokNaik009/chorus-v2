/**
 * herdr's launch-and-status commands: `status`, `api`, `channel`, `update`, `server`,
 * `server update-agent-manifests`. Ported from herdr's `src/cli/{status,api,server}.rs`
 * and `src/cli.rs` (`run_channel_command`); output text, JSON keys and exit codes are
 * herdr's.
 */
import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { configSearchPaths, parseToml } from '@leap-chorus/config-loader'
import { agentDetectionStateRoot, catalogUrl, checkAndUpdate, resolveDaemonEntry, resolveDataRoot } from '@leap-chorus/daemon'
import { HERDR_COMPAT_PROTOCOL, HERDR_COMPAT_VERSION } from '@leap-chorus/protocol'
import { isServerNotRunning, sendHerdrRequest, type HerdrCliContext } from '../herdr-cli.js'
import { assetPath, err, isHelp, out, printResponse } from './common.js'
import { activeSessionName } from './sessions.js'

/** herdr's `ENDPOINT_PROTOCOL_GENERATION`: ours is the generation our ping reports. */
const ENDPOINT_PROTOCOL_GENERATION = 1
/** How a source checkout updates; we have no release channel to self-update from. */
const UPDATE_COMMAND = 'git pull && pnpm install && pnpm build'

// ---- status ------------------------------------------------------------------------

type Pong = { version?: string; protocol?: number; capabilities?: Record<string, unknown> | null }

async function serverRuntime(context: HerdrCliContext): Promise<Pong | null> {
  try {
    const response = (await sendHerdrRequest(context.socket, { id: 'api-client:status', method: 'ping', params: {} }, 10_000)) as { result?: Pong }
    return response.result ?? {}
  } catch (error) {
    if (isServerNotRunning(error)) return null
    throw error
  }
}

function printStatusHelp(): void {
  err('herdr status commands:\n')
  err('  herdr status [--json]         show local client and running server status\n')
  err('  herdr status server [--json]  show running server status\n')
  err('  herdr status client [--json]  show local client binary status\n')
}

const label = (value: boolean | null): string => (value === null ? 'unknown' : value ? 'yes' : 'no')

export async function status(scope: 'full' | 'server' | 'client', args: readonly string[], context: HerdrCliContext): Promise<number> {
  let json = false
  if (scope === 'full') {
    if (args.length === 1 && isHelp(args[0])) {
      printStatusHelp()
      return 0
    }
    if (args.length === 1 && args[0] === '--json') json = true
    else if (args.length > 0) {
      printStatusHelp()
      return 2
    }
  } else if (args.length === 1 && args[0] === '--json') json = true
  else if (args.length > 0) {
    err(`usage: herdr status ${scope} [--json]\n`)
    return 2
  }

  const client = {
    version: HERDR_COMPAT_VERSION,
    channel: configuredChannel(context.env),
    protocol: HERDR_COMPAT_PROTOCOL,
    endpoint_protocol_generation: ENDPOINT_PROTOCOL_GENERATION,
    endpoint_capabilities: [] as string[],
    remote_host_bridge: false,
    remote_bridge_idle_timeout: false,
    binary: resolve(process.argv[1] ?? process.execPath),
    session: activeSessionName(context.env)
  }
  if (scope === 'client') {
    if (json) out(`${JSON.stringify(client)}\n`)
    else {
      out(`version: ${client.version}\nchannel: ${client.channel}\nprotocol: ${client.protocol}\n`)
      out(`endpoint_protocol_generation: ${client.endpoint_protocol_generation}\nbinary: ${client.binary}\n`)
    }
    return 0
  }

  let pong: Pong | null
  try {
    pong = await serverRuntime(context)
  } catch (error) {
    err(`${error instanceof Error ? error.message : String(error)}\n`)
    return 1
  }
  const caps = pong?.capabilities ?? null
  const generation = typeof caps?.['endpoint_protocol_generation'] === 'number' ? (caps['endpoint_protocol_generation'] as number) : null
  const restartNeeded = pong === null ? false : generation !== ENDPOINT_PROTOCOL_GENERATION
  const stale = pong === null ? false : typeof pong.version === 'string' ? pong.version !== HERDR_COMPAT_VERSION : null
  const server = pong === null
    ? {
        status: 'not_running', running: false, version: null, protocol: null, capabilities: null, compatible: null,
        endpoint_compatible: null, socket: context.socket, session: client.session, restart_needed: false, server_binary_stale: false
      }
    : {
        status: 'running',
        running: true,
        version: pong.version ?? null,
        protocol: pong.protocol ?? null,
        capabilities: caps === null ? null : {
          live_handoff: caps['live_handoff'] === true,
          detached_server_daemon: caps['detached_server_daemon'] === true,
          endpoint_protocol_generation: generation,
          surface_interest: caps['surface_interest'] === true,
          health_check: caps['health_check'] === true,
          ssh_agent_registration: caps['ssh_agent_registration'] === true
        },
        compatible: typeof pong.protocol === 'number' ? pong.protocol === HERDR_COMPAT_PROTOCOL : null,
        endpoint_compatible: generation === null ? null : generation === ENDPOINT_PROTOCOL_GENERATION,
        socket: context.socket,
        session: client.session,
        restart_needed: restartNeeded,
        server_binary_stale: stale
      }

  const serverBody = (indent: string): string => {
    if (pong === null) return `${indent}status: not running\n${indent}socket: ${context.socket}\n`
    return (
      `${indent}status: running\n` +
      `${indent}version: ${pong.version ?? 'unknown'}\n` +
      `${indent}endpoint_compatible: ${label(server.endpoint_compatible)}\n` +
      `${indent}private_protocol: ${pong.protocol ?? 'unknown'}\n` +
      `${indent}private_protocol_compatible: ${label(server.compatible)}\n` +
      `${indent}socket: ${context.socket}\n`
    )
  }

  if (scope === 'server') {
    out(json ? `${JSON.stringify(server)}\n` : serverBody(''))
    return 0
  }
  if (json) {
    out(`${JSON.stringify({ client, server, update: { restart_needed: restartNeeded, server_binary_stale: stale } })}\n`)
    return 0
  }
  out('client:\n')
  out(`  version: ${client.version}\n  channel: ${client.channel}\n  protocol: ${client.protocol}\n`)
  out(`  endpoint_protocol_generation: ${client.endpoint_protocol_generation}\n\n`)
  out(`server:\n${serverBody('  ')}\n`)
  out(`update:\n  restart_needed: ${label(restartNeeded)}\n  server_binary_stale: ${label(stale)}\n`)
  return 0
}

// ---- api ---------------------------------------------------------------------------

function printApiHelp(): void {
  err('herdr api commands:\n  herdr api snapshot\n  herdr api schema [--json | --output PATH]\n')
}

/** `herdr api` alone or with an unknown word. */
export async function apiGroup(args: readonly string[]): Promise<number> {
  printApiHelp()
  return isHelp(args[0]) ? 0 : 2
}

/**
 * herdr's schema, as herdr bundles it: `include_str!` of its generated
 * `docs/next/api/herdr-api.schema.json`, which we ship unmodified in
 * `assets/herdr/` (every method in it is answered by our socket).
 */
function schemaText(): string {
  const path = assetPath('herdr', 'herdr-api.schema.json')
  if (path === null) throw new Error('the bundled API schema is missing (assets/herdr/herdr-api.schema.json)')
  return readFileSync(path, 'utf8')
}

export async function apiSchema(args: readonly string[]): Promise<number> {
  const [first, second] = args
  if (args.length === 0) {
    const value = JSON.parse(schemaText()) as { protocol?: number; schema_version?: number; schemas?: Record<string, unknown> }
    const schemas = Object.keys(value.schemas ?? {}).sort()
    out(
      `Herdr API schema\nprotocol: ${value.protocol}\nschema_version: ${value.schema_version}\nschemas: ${schemas.join(', ')}\n\n` +
        'Use `herdr api schema --json` to print the full schema.\nUse `herdr api schema --output PATH` to write it to a file.\n'
    )
    return 0
  }
  if (args.length === 1 && first === '--json') {
    out(schemaText())
    return 0
  }
  if (args.length === 2 && first === '--output') {
    writeFileSync(second as string, schemaText())
    out(`wrote API schema to ${second}\n`)
    return 0
  }
  if (args.length === 1 && first === '--output') {
    err('missing value for --output\n')
    return 2
  }
  if (args.length === 1 && isHelp(first)) {
    err('usage: herdr api schema [--json | --output PATH]\n')
    return 0
  }
  if (args.length === 1 && first?.startsWith('-') === true) {
    err(`unknown option: ${first}\n`)
    return 2
  }
  err('usage: herdr api schema [--json | --output PATH]\n')
  return 2
}

// ---- channel and update --------------------------------------------------------------

/** The config file `channel set` writes: the one that loads, else the first search path. */
function configFile(env: NodeJS.ProcessEnv): string {
  const paths = configSearchPaths(env)
  return paths.find((path) => existsSync(path)) ?? (paths[0] as string)
}

/** herdr's `config.update.channel`, `stable` unless the config says `preview`. */
export function configuredChannel(env: NodeJS.ProcessEnv): 'stable' | 'preview' {
  const path = configSearchPaths(env).find((candidate) => existsSync(candidate))
  if (path === undefined) return 'stable'
  try {
    const update = parseToml(readFileSync(path, 'utf8'))['update'] as Record<string, unknown> | undefined
    return update?.['channel'] === 'preview' ? 'preview' : 'stable'
  } catch {
    return 'stable'
  }
}

function printChannelHelp(): void {
  err('herdr channel commands:\n')
  err('  herdr channel show                  print the configured update channel\n')
  err('  herdr channel set <stable|preview>  choose the update channel\n')
}

export async function channelGroup(args: readonly string[]): Promise<number> {
  printChannelHelp()
  return isHelp(args[0]) ? 0 : 2
}

export async function channelShow(args: readonly string[], context: HerdrCliContext): Promise<number> {
  if (args.length > 0) {
    printChannelHelp()
    return 2
  }
  out(`${configuredChannel(context.env)}\n`)
  return 0
}

/** herdr's `upsert_section_value`: set `key` in `[section]`, adding either as needed. */
function upsertSectionValue(content: string, section: string, key: string, value: string): string {
  const lines = content.split('\n')
  const header = lines.findIndex((line) => line.trim() === `[${section}]`)
  if (header === -1) {
    const prefix = content.length === 0 || content.endsWith('\n') ? content : `${content}\n`
    return `${prefix}${prefix.length > 0 ? '\n' : ''}[${section}]\n${key} = ${value}\n`
  }
  let end = lines.length
  for (let i = header + 1; i < lines.length; i++) {
    if (/^\s*\[/u.test(lines[i] as string)) {
      end = i
      break
    }
  }
  for (let i = header + 1; i < end; i++) {
    if (new RegExp(`^\\s*${key}\\s*=`, 'u').test(lines[i] as string)) {
      lines[i] = `${key} = ${value}`
      return lines.join('\n')
    }
  }
  lines.splice(header + 1, 0, `${key} = ${value}`)
  return lines.join('\n')
}

export async function channelSet(args: readonly string[], context: HerdrCliContext): Promise<number> {
  const channel = args.length === 1 && (args[0] === 'stable' || args[0] === 'preview') ? args[0] : null
  if (channel === null) {
    err('usage: herdr channel set <stable|preview>\n')
    return 2
  }
  // herdr refuses preview for installs it cannot self-update (Homebrew, mise, Nix); a
  // source checkout is one of those.
  if (channel === 'preview') {
    err(`preview channel is only available for direct Herdr installs; leap-chorus source installs update through \`${UPDATE_COMMAND}\`.\n`)
    return 1
  }
  const path = configFile(context.env)
  const content = existsSync(path) ? readFileSync(path, 'utf8') : ''
  try {
    parseToml(content)
  } catch (error) {
    err(`config file at ${path} is invalid TOML: ${error instanceof Error ? error.message : String(error)}. Fix it before changing the update channel.\n`)
    return 1
  }
  const updated = upsertSectionValue(content, 'update', 'channel', `"${channel}"`)
  try {
    parseToml(updated)
  } catch (error) {
    err(`changing the update channel would make ${path} invalid TOML: ${error instanceof Error ? error.message : String(error)}; leaving config unchanged\n`)
    return 1
  }
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, updated)
  out(`Herdr update channel set to ${channel} in ${path}.\n`)
  out(`Use \`${UPDATE_COMMAND}\` to update leap-chorus source installs.\n`)
  return 0
}

/** herdr's `update`, as it answers for an install it cannot self-update. */
export async function update(args: readonly string[]): Promise<number> {
  for (const arg of args) {
    if (arg === '--handoff') continue
    if (isHelp(arg)) {
      err('usage: herdr update [--handoff]\n')
      return 0
    }
    err(`unknown update option: ${arg}\nusage: herdr update [--handoff]\n`)
    return 2
  }
  err(`self-update is disabled for leap-chorus source installs; run \`${UPDATE_COMMAND}\`\n`)
  return 1
}

// ---- server ------------------------------------------------------------------------

function printServerHelp(): void {
  err('herdr server commands:\n')
  err('  herdr server                run as headless server\n')
  err('  herdr server stop           stop the running server via the API socket\n')
  err('  herdr server reload-config  reload config.toml in the running server\n')
  err('  herdr server agent-manifests [--json]  show agent detection manifest status\n')
  err('  herdr server update-agent-manifests [--json]  fetch and reload agent detection manifests\n')
  err('  herdr server reload-agent-manifests  reload agent detection manifests in the running server\n')
}

/** `herdr server`: the daemon in the foreground, for supervised setups. */
export async function server(args: readonly string[], context: HerdrCliContext): Promise<number> {
  if (args.length > 0) {
    printServerHelp()
    return isHelp(args[0]) ? 0 : 2
  }
  const dataRoot = context.dataRoot ?? resolveDataRoot(context.env)
  const child = spawn(process.execPath, [resolveDaemonEntry(context.env), '--data-root', dataRoot], { stdio: 'inherit', env: context.env })
  const forward = (signal: NodeJS.Signals) => () => child.kill(signal)
  const onInt = forward('SIGINT')
  const onTerm = forward('SIGTERM')
  process.on('SIGINT', onInt)
  process.on('SIGTERM', onTerm)
  return await new Promise<number>((resolveExit) => {
    child.on('exit', (code, signal) => {
      process.off('SIGINT', onInt)
      process.off('SIGTERM', onTerm)
      resolveExit(code ?? (signal === null ? 1 : 0))
    })
    child.on('error', (error) => {
      err(`${error.message}\n`)
      resolveExit(1)
    })
  })
}

/**
 * herdr's `server update-agent-manifests` (`update_agent_manifest_status`): this process
 * fetches the catalog and caches newer manifests, then asks the server to reload them
 * and prints its status. A fetch that fails outright is herdr's
 * `agent_manifest_update_failed`.
 */
export async function updateAgentManifests(args: readonly string[], context: HerdrCliContext): Promise<number> {
  const json = args.length === 1 && args[0] === '--json'
  if (args.length > 0 && !json) {
    err('usage: herdr server update-agent-manifests [--json]\n')
    return 2
  }
  try {
    await checkAndUpdate({ stateRoot: agentDetectionStateRoot(context.dataRoot ?? resolveDataRoot(context.env)), url: catalogUrl(context.env) })
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    if (json) return printResponse({ id: 'cli:server:update-agent-manifests', error: { code: 'agent_manifest_update_failed', message } })
    err(`failed to update agent detection manifests: ${message}\n`)
    return 1
  }
  const reload = (await sendHerdrRequest(context.socket, { id: 'cli:server:reload-agent-manifests', method: 'server.reload_agent_manifests', params: {} }, 10_000)) as { error?: unknown }
  if (reload.error !== undefined) return printResponse(reload)
  const response = (await sendHerdrRequest(context.socket, { id: 'cli:server:agent-manifests', method: 'server.agent_manifests', params: {} }, 10_000)) as { result?: Record<string, unknown>; error?: unknown }
  if (json || response.error !== undefined || response.result === undefined) return printResponse(response)
  out(agentManifestStatusText(response.result))
  return 0
}

/** herdr's `print_agent_manifest_status`. */
export function agentManifestStatusText(result: Record<string, unknown>): string {
  const str = (value: unknown, fallback: string): string => (typeof value === 'string' ? value : fallback)
  const lines = [
    `last check: ${typeof result['last_check_unix'] === 'number' ? String(result['last_check_unix']) : 'never'}`,
    `result: ${str(result['last_result'], 'not checked')}`,
    ''
  ]
  const manifests = Array.isArray(result['manifests']) ? (result['manifests'] as Record<string, unknown>[]) : []
  for (const manifest of manifests) {
    const shadowing = manifest['local_override_shadowing_remote'] === true
    const marker = shadowing ? '!' : typeof manifest['remote_update_error'] === 'string' ? 'x' : ' '
    lines.push(`${marker} ${str(manifest['agent'], '-').padEnd(9)} ${str(manifest['source_kind'], '-').padEnd(14)} active ${str(manifest['active_version'], '-').padEnd(14)} remote ${str(manifest['cached_remote_version'], '-').padEnd(14)} ${str(manifest['remote_update_result'], 'not checked')}`)
    if (typeof manifest['remote_update_error'] === 'string') lines.push(`  ${manifest['remote_update_error']}`)
    else if (shadowing) lines.push('  local override shadows cached remote rules')
    else if (typeof manifest['warning'] === 'string') lines.push(`  ${manifest['warning']}`)
  }
  return `${lines.join('\n')}\n`
}
