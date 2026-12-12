/**
 * The remote agent-detection manifest feed: fetch the published catalog, validate each
 * manifest, and cache the ones that are newer.
 *
 * Ported from herdr's `src/detect/manifest_update.rs` (Apache-2.0, herdr e8d7d970):
 * the catalog (`index.toml`: `schema_version = 1`, `[[agents]] id, path`), dotted
 * numeric versions, the per-agent outcomes (`updated`, `current`, `failed`), the
 * refusals (an older version, changed content under the same version, an unsafe path, a
 * manifest for another agent or a newer engine) and `status.toml`. Fetching is `curl`
 * as a subprocess with herdr's limits (256 KiB, 5 s connect, 15 s total, 2 retries).
 *
 * The catalog is herdr's own (`https://herdr.dev/agent-detection/index.toml`): the
 * manifests bundled here are herdr's, so its published rules are the updates to them.
 * `LEAP_CHORUS_AGENT_DETECTION_MANIFEST_CATALOG_URL` (or herdr's
 * `HERDR_AGENT_DETECTION_MANIFEST_CATALOG_URL`) points it elsewhere.
 *
 * Nothing here runs on its own. The daemon calls `checkAndUpdate` in the background
 * when `update.manifest_check` allows it, and `server update-agent-manifests` calls it
 * on request.
 */

import { execFile } from 'node:child_process'
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { parseToml } from '@leap-chorus/config-loader'
import { identifyAgent } from './agents.js'
import { MANIFEST_ENGINE_VERSION, parseManifest, type AgentManifest } from './manifest.js'

export const DEFAULT_CATALOG_URL = 'https://herdr.dev/agent-detection/index.toml'
export const CATALOG_URL_ENVS = ['LEAP_CHORUS_AGENT_DETECTION_MANIFEST_CATALOG_URL', 'HERDR_AGENT_DETECTION_MANIFEST_CATALOG_URL'] as const
export const MAX_FETCH_BYTES = 256 * 1024

// ---- versions ---------------------------------------------------------------------

/** herdr's `ManifestVersion::parse`: dotted numeric, no empty segment. Throws its message. */
export function parseManifestVersion(value: string): string {
  const trimmed = value.trim()
  if (trimmed.length === 0) throw new Error('version must not be empty')
  for (const segment of trimmed.split('.')) {
    if (segment.length === 0) throw new Error(`version ${JSON.stringify(trimmed)} contains an empty segment`)
    if (!/^\d+$/u.test(segment)) throw new Error(`version ${JSON.stringify(trimmed)} must be dotted numeric`)
    if (segment.length > 19) throw new Error(`version ${JSON.stringify(trimmed)} contains an oversized segment`)
  }
  return trimmed
}

/** herdr's `Ord for ManifestVersion`: segment by segment, missing trailing segments as zero. */
export function compareManifestVersions(left: string, right: string): number {
  const a = left.trim().split('.')
  const b = right.trim().split('.')
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    const x = BigInt(/^\d+$/u.test(a[i] ?? '') ? (a[i] as string) : '0')
    const y = BigInt(/^\d+$/u.test(b[i] ?? '') ? (b[i] as string) : '0')
    if (x !== y) return x < y ? -1 : 1
  }
  return 0
}

// ---- status -----------------------------------------------------------------------

export interface AgentRemoteStatus {
  readonly cachedVersion: string | null
  readonly attemptedVersion: string | null
  readonly lastCheckedUnix: number | null
  readonly lastResult: string
  readonly lastError: string | null
}

export interface ManifestUpdateStatus {
  lastCheckUnix: number | null
  lastResult: string | null
  agents: Record<string, AgentRemoteStatus>
}

export interface ManifestUpdateCommit {
  readonly agent: string
  readonly version: string
}

export interface ManifestUpdateOutput {
  readonly checked: readonly string[]
  readonly updated: readonly ManifestUpdateCommit[]
  readonly status: ManifestUpdateStatus
}

export function statusPath(stateRoot: string): string {
  return join(stateRoot, 'status.toml')
}

export function remoteManifestPath(stateRoot: string, agent: string): string {
  return join(stateRoot, 'remote', `${agent}.toml`)
}

const text = (value: unknown): string | null => (typeof value === 'string' ? value : null)
const int = (value: unknown): number | null => (typeof value === 'number' && Number.isFinite(value) ? value : typeof value === 'bigint' ? Number(value) : null)

/** herdr's `load_status`: a missing or unreadable file is the empty status. */
export function loadStatus(stateRoot: string): ManifestUpdateStatus {
  const empty: ManifestUpdateStatus = { lastCheckUnix: null, lastResult: null, agents: {} }
  let document: Record<string, unknown>
  try {
    document = parseToml(readFileSync(statusPath(stateRoot), 'utf8')) as Record<string, unknown>
  } catch {
    return empty
  }
  const agents: Record<string, AgentRemoteStatus> = {}
  const rawAgents = document['agents']
  if (typeof rawAgents === 'object' && rawAgents !== null && !Array.isArray(rawAgents)) {
    for (const [agent, raw] of Object.entries(rawAgents as Record<string, unknown>)) {
      if (typeof raw !== 'object' || raw === null) continue
      const entry = raw as Record<string, unknown>
      const lastResult = text(entry['last_result'])
      if (lastResult === null) continue
      agents[agent] = {
        cachedVersion: text(entry['cached_version']),
        attemptedVersion: text(entry['attempted_version']),
        lastCheckedUnix: int(entry['last_checked_unix']),
        lastResult,
        lastError: text(entry['last_error'])
      }
    }
  }
  return { lastCheckUnix: int(document['last_check_unix']), lastResult: text(document['last_result']), agents }
}

/** TOML basic string. JSON's escapes are a subset of TOML's. */
const quoted = (value: string): string => JSON.stringify(value)

/** herdr's `save_status` (`toml::to_string_pretty` of the same struct). */
export function saveStatus(stateRoot: string, status: ManifestUpdateStatus): void {
  const lines: string[] = []
  if (status.lastCheckUnix !== null) lines.push(`last_check_unix = ${status.lastCheckUnix}`)
  if (status.lastResult !== null) lines.push(`last_result = ${quoted(status.lastResult)}`)
  for (const agent of Object.keys(status.agents).sort()) {
    const entry = status.agents[agent] as AgentRemoteStatus
    lines.push('', `[agents.${/^[A-Za-z0-9_-]+$/u.test(agent) ? agent : quoted(agent)}]`)
    if (entry.cachedVersion !== null) lines.push(`cached_version = ${quoted(entry.cachedVersion)}`)
    if (entry.attemptedVersion !== null) lines.push(`attempted_version = ${quoted(entry.attemptedVersion)}`)
    if (entry.lastCheckedUnix !== null) lines.push(`last_checked_unix = ${entry.lastCheckedUnix}`)
    lines.push(`last_result = ${quoted(entry.lastResult)}`)
    if (entry.lastError !== null) lines.push(`last_error = ${quoted(entry.lastError)}`)
  }
  atomicWrite(statusPath(stateRoot), `${lines.join('\n')}\n`)
}

/** Sibling temp file, then rename: a reader never sees half a manifest. */
function atomicWrite(path: string, contents: string): void {
  mkdirSync(dirname(path), { recursive: true })
  const temp = join(dirname(path), `.${path.slice(path.lastIndexOf('/') + 1)}.${process.pid}.${process.hrtime.bigint()}.tmp`)
  try {
    writeFileSync(temp, contents)
    renameSync(temp, path)
  } catch (error) {
    rmSync(temp, { force: true })
    throw error
  }
}

// ---- manifests --------------------------------------------------------------------

/** herdr's `manifest_matches_agent`: by id, by alias, or by either naming the agent. */
export function manifestMatchesAgent(manifest: AgentManifest, agent: string): boolean {
  return manifest.id === agent || manifest.aliases.includes(agent) || identifyAgent(manifest.id)?.id === agent ||
    manifest.aliases.some((alias) => identifyAgent(alias)?.id === agent)
}

/** herdr's `parse_remote_manifest_for_agent`. Throws herdr's message. */
export function parseRemoteManifestForAgent(agent: string, content: string): { manifest: AgentManifest; version: string } {
  const manifest = parseManifest(content)
  if (!manifestMatchesAgent(manifest, agent)) throw new Error(`manifest id ${manifest.id} does not match ${agent}`)
  if (manifest.version === null) throw new Error('remote manifest must include version')
  const version = parseManifestVersion(manifest.version)
  if (manifest.minEngineVersion === null) throw new Error('remote manifest must include min_engine_version')
  if (manifest.minEngineVersion > MANIFEST_ENGINE_VERSION) {
    throw new Error(`manifest requires engine ${manifest.minEngineVersion}, current engine is ${MANIFEST_ENGINE_VERSION}`)
  }
  return { manifest, version }
}

export function cachedRemoteVersion(stateRoot: string, agent: string): string | null {
  try {
    return parseRemoteManifestForAgent(agent, readFileSync(remoteManifestPath(stateRoot, agent), 'utf8')).version
  } catch {
    return null
  }
}

// ---- catalog ----------------------------------------------------------------------

interface CatalogAgent {
  readonly agent: string
  readonly path: string
}

const unsafePath = (path: string): boolean => path.includes('://') || path.startsWith('/') || path.split('/').includes('..')

/** herdr's `parse_catalog`. Unknown agents are skipped; anything unsafe refuses the whole catalog. */
export function parseCatalog(content: string): CatalogAgent[] {
  let document: Record<string, unknown>
  try {
    document = parseToml(content) as Record<string, unknown>
  } catch (error) {
    throw new Error(`failed to parse catalog TOML: ${error instanceof Error ? error.message : String(error)}`)
  }
  for (const key of Object.keys(document)) {
    if (key !== 'schema_version' && key !== 'agents') throw new Error(`failed to parse catalog TOML: unknown field \`${key}\``)
  }
  const schema = int(document['schema_version'])
  if (schema === null) throw new Error('failed to parse catalog TOML: missing field `schema_version`')
  if (schema !== 1) throw new Error(`unsupported catalog schema_version ${schema}`)
  const raw = document['agents'] ?? []
  if (!Array.isArray(raw)) throw new Error('failed to parse catalog TOML: `agents` must be an array of tables')
  const seen = new Set<string>()
  const agents: CatalogAgent[] = []
  for (const entry of raw) {
    if (typeof entry !== 'object' || entry === null) throw new Error('failed to parse catalog TOML: `agents` must be an array of tables')
    const { id, path, ...rest } = entry as Record<string, unknown>
    if (typeof id !== 'string' || typeof path !== 'string' || Object.keys(rest).length > 0) {
      throw new Error('failed to parse catalog TOML: an agent entry needs exactly `id` and `path`')
    }
    const agent = identifyAgent(id.trim())?.id
    if (agent === undefined) continue
    if (path.trim().length === 0) throw new Error(`catalog entry ${id} has an empty path`)
    if (unsafePath(path)) throw new Error(`catalog entry ${id} has an unsafe path ${path}`)
    if (seen.has(agent)) throw new Error(`catalog contains duplicate agent ${id}`)
    seen.add(agent)
    agents.push({ agent, path })
  }
  return agents
}

export function catalogUrl(env: NodeJS.ProcessEnv = process.env): string {
  for (const name of CATALOG_URL_ENVS) {
    const value = env[name]?.trim()
    if (value !== undefined && value.length > 0) return value
  }
  return DEFAULT_CATALOG_URL
}

/** herdr's `fetch_text`: `curl -sfL`, bounded in time and size. */
export function fetchText(url: string): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(
      'curl',
      ['-sfL', '--retry', '2', '--connect-timeout', '5', '--max-time', '15', '--max-filesize', String(MAX_FETCH_BYTES), url],
      { encoding: 'buffer', maxBuffer: MAX_FETCH_BYTES + 1, timeout: 60_000 },
      (error, stdout) => {
        if (error !== null) {
          const code = (error as NodeJS.ErrnoException).code
          if (code === 'ENOENT') return reject(new Error('curl failed: curl is not installed'))
          if (code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') return reject(new Error(`response from ${url} exceeded ${MAX_FETCH_BYTES} bytes`))
          return reject(new Error(`failed to fetch ${url}`))
        }
        if (stdout.length > MAX_FETCH_BYTES) return reject(new Error(`response from ${url} exceeded ${MAX_FETCH_BYTES} bytes`))
        const decoded = stdout.toString('utf8')
        if (decoded.includes('\uFFFD') && !Buffer.from(decoded, 'utf8').equals(stdout)) return reject(new Error('response was not UTF-8'))
        resolve(decoded)
      }
    )
  })
}

function joinUrl(base: string, path: string): string {
  if (unsafePath(path)) throw new Error(`unsafe manifest path ${path}`)
  return `${base.replace(/\/+$/u, '')}/${path}`
}

export interface CheckOptions {
  /** herdr's `<state dir>/agent-detection`. */
  readonly stateRoot: string
  readonly url?: string
  readonly fetch?: (url: string) => Promise<string>
  readonly now?: () => number
}

/** herdr's `process_agent_manifest`: commit a newer manifest; null when already current. */
function processAgentManifest(stateRoot: string, agent: string, content: string): ManifestUpdateCommit | null {
  const parsed = parseRemoteManifestForAgent(agent, content)
  const current = cachedRemoteVersion(stateRoot, agent)
  if (current !== null) {
    const order = compareManifestVersions(parsed.version, current)
    if (order < 0) throw new Error(`remote version ${parsed.version} is older than cached ${current}`)
    if (order === 0) {
      let committed = ''
      try {
        committed = readFileSync(remoteManifestPath(stateRoot, agent), 'utf8')
      } catch {
        // Unreadable counts as different content.
      }
      if (committed !== content) throw new Error(`remote version ${parsed.version} changed content without a version bump`)
      return null
    }
  }
  atomicWrite(remoteManifestPath(stateRoot, agent), content)
  return { agent, version: parsed.version }
}

/**
 * herdr's `check_and_update`. Rejects only when the catalog itself cannot be fetched or
 * read; one agent's failure is recorded on that agent and the rest go on.
 */
export async function checkAndUpdate(options: CheckOptions): Promise<ManifestUpdateOutput> {
  const url = options.url ?? catalogUrl()
  const fetch = options.fetch ?? fetchText
  const catalog = parseCatalog(await fetch(url))
  const slash = url.lastIndexOf('/')
  if (slash === -1) throw new Error(`catalog URL ${url} has no base path`)
  const base = url.slice(0, slash)
  const status = loadStatus(options.stateRoot)
  const checkTime = Math.floor((options.now?.() ?? Date.now()) / 1000)
  status.lastCheckUnix = checkTime
  status.lastResult = 'checked'

  const updated: ManifestUpdateCommit[] = []
  for (const entry of catalog) {
    try {
      let content: string
      try {
        content = await fetch(joinUrl(base, entry.path))
      } catch (error) {
        throw new Error(`fetch failed: ${error instanceof Error ? error.message : String(error)}`)
      }
      const commit = processAgentManifest(options.stateRoot, entry.agent, content)
      if (commit !== null) {
        status.agents[entry.agent] = { cachedVersion: commit.version, attemptedVersion: commit.version, lastCheckedUnix: checkTime, lastResult: 'updated', lastError: null }
        updated.push(commit)
      } else {
        status.agents[entry.agent] = { cachedVersion: cachedRemoteVersion(options.stateRoot, entry.agent), attemptedVersion: null, lastCheckedUnix: checkTime, lastResult: 'current', lastError: null }
      }
    } catch (error) {
      status.agents[entry.agent] = {
        cachedVersion: cachedRemoteVersion(options.stateRoot, entry.agent),
        attemptedVersion: null,
        lastCheckedUnix: checkTime,
        lastResult: 'failed',
        lastError: error instanceof Error ? error.message : String(error)
      }
    }
  }

  try {
    saveStatus(options.stateRoot, status)
  } catch (error) {
    status.lastResult = `failed_to_save_status: ${error instanceof Error ? error.message : String(error)}`
  }
  return { checked: catalog.map((entry) => entry.agent), updated, status }
}

/** herdr's `auto_update` failure path: record that the whole check failed. */
export function recordCheckFailure(stateRoot: string, error: unknown, now: () => number = Date.now): ManifestUpdateStatus {
  const status = loadStatus(stateRoot)
  status.lastCheckUnix = Math.floor(now() / 1000)
  status.lastResult = `failed: ${error instanceof Error ? error.message : String(error)}`
  try {
    saveStatus(stateRoot, status)
  } catch {
    // The status file is advisory.
  }
  return status
}
