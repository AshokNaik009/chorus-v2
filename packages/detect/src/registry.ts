/**
 * Which manifest is in force for an agent, and how it gets replaced.
 *
 * Three sources, in precedence order (herdr's `load_manifest_uncached`,
 * `src/detect/manifest.rs`, Apache-2.0, herdr e8d7d970):
 *
 * 1. a local override at `<config dir>/agent-detection/<id>.toml`
 * 2. the cached remote manifest, when it is not older than the bundled one
 * 3. the bundled manifest
 *
 * The remote layer is only a *cache on disk*: `manifest-update.ts` is what fetches the
 * published catalog and writes `<state>/agent-detection/remote/<id>.toml`, and it does
 * so only when `update.manifest_check` allows it or someone runs
 * `server update-agent-manifests`. A cached file is parsed, validated against the
 * engine's limits and matched to its agent before it is used; one that fails any of
 * that falls back to the bundled manifest with a warning `agent.explain` shows.
 *
 * ## Why an override at all
 *
 * Detection goes stale the day an agent ships a new spinner. An override plus
 * `server.reload_agent_manifests` lets someone fix their own machine in a minute,
 * without a release, and is how a fix is *developed* before it is bundled.
 */

import { existsSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { isAbsolute, join } from 'node:path'
import { BUNDLED_MANIFESTS } from './bundled.js'
import { compileManifest, parseManifest, type AgentManifest, type CompiledManifest } from './manifest.js'
import { compareManifestVersions, manifestMatchesAgent, parseRemoteManifestForAgent, remoteManifestPath } from './manifest-update.js'

export type ManifestSourceKind = 'bundled' | 'remote' | 'override'

export interface LoadedManifest {
  readonly compiled: CompiledManifest
  readonly source: ManifestSourceKind
  /** Where an override or a cached remote manifest came from. Null for bundled. */
  readonly path: string | null
  /** Why an override or a remote manifest was ignored, if one was. Surfaced by `agent.explain`. */
  readonly warning: string | null
  /** The version of the remote manifest cached on disk, whether or not it is the one in force. */
  readonly cachedRemoteVersion: string | null
  /** A local override is hiding a cached remote manifest. */
  readonly localOverrideShadowingRemote: boolean
}

export interface ManifestRegistryOptions {
  /** Where overrides live. Defaults to the XDG config dir. */
  readonly overrideDir?: string
  /**
   * herdr's `<state dir>/agent-detection`: `remote/<id>.toml` under it is the cached
   * remote manifest. Absent means there is no remote layer (bundled and overrides only).
   */
  readonly remoteStateRoot?: string
  /** Injected in tests. Returns the file's text, or throws. */
  readonly readFile?: (path: string) => string
}

/** `$XDG_CONFIG_HOME/leap-chorus/agent-detection`, else `~/.config/leap-chorus/...`. */
export function defaultOverrideDir(env: NodeJS.ProcessEnv = process.env): string {
  const xdg = env['XDG_CONFIG_HOME']
  const base = xdg !== undefined && xdg.length > 0 && isAbsolute(xdg) ? xdg : join(homedir(), '.config')
  return join(base, 'leap-chorus', 'agent-detection')
}

export class ManifestRegistry {
  private readonly overrideDir: string
  readonly remoteStateRoot: string | null
  private readonly read: (path: string) => string
  private readonly injectedRead: boolean
  private readonly cache = new Map<string, LoadedManifest | null>()

  constructor(options: ManifestRegistryOptions = {}) {
    this.overrideDir = options.overrideDir ?? defaultOverrideDir()
    this.remoteStateRoot = options.remoteStateRoot ?? null
    this.injectedRead = options.readFile !== undefined
    this.read = options.readFile ?? ((path) => readFileSync(path, 'utf8'))
  }

  /** Every agent id with a bundled manifest. */
  get ids(): string[] {
    return BUNDLED_MANIFESTS.map(([id]) => id)
  }

  /**
   * The manifest for an agent, compiled, cached.
   *
   * Cached because compiling one manifest builds ~40 `RegExp` objects and the poll
   * would otherwise do that per pane per tick. `reload` is the only way to drop it.
   */
  get(id: string): LoadedManifest | null {
    const cached = this.cache.get(id)
    if (cached !== undefined) return cached
    const loaded = this.load(id)
    this.cache.set(id, loaded)
    return loaded
  }

  /** Drop the cache so the next `get` re-reads overrides. `agent.reload_manifests`. */
  reload(ids?: readonly string[]): string[] {
    if (ids === undefined) this.cache.clear()
    else for (const id of ids) this.cache.delete(id)
    const reloaded: string[] = []
    for (const id of ids ?? this.ids) {
      if (this.get(id) !== null) reloaded.push(id)
    }
    return reloaded
  }

  private load(id: string): LoadedManifest | null {
    const bundledSource = BUNDLED_MANIFESTS.find(([bundledId]) => bundledId === id)?.[1]
    if (bundledSource === undefined) return null
    // A bundled manifest that does not compile is a build error, not a runtime one:
    // `bundled.test.ts` compiles every one of them.
    const bundledManifest = parseManifest(bundledSource)
    const bundled = (warning: string | null, cachedRemoteVersion: string | null, shadowing: boolean): LoadedManifest => ({
      compiled: compileManifest(bundledManifest),
      source: 'bundled',
      path: null,
      warning,
      cachedRemoteVersion,
      localOverrideShadowingRemote: shadowing
    })

    const remote = this.readRemote(id, bundledManifest, bundled)
    const cachedRemoteVersion = remote?.cachedRemoteVersion ?? null

    const path = join(this.overrideDir, `${id}.toml`)
    let text: string
    try {
      text = this.read(path)
    } catch {
      // A missing override is the normal case, not a problem to report.
      return remote ?? bundled(null, null, false)
    }

    const shadowing = cachedRemoteVersion !== null
    const fallback = (warning: string): LoadedManifest => ({
      ...(remote ?? bundled(null, cachedRemoteVersion, shadowing)),
      warning,
      localOverrideShadowingRemote: shadowing
    })
    let manifest: AgentManifest
    try {
      manifest = parseManifest(text)
    } catch (error) {
      // A broken override falls back rather than failing: the alternative is a pane
      // that reports nothing because a file the user was editing has a typo in it.
      return fallback(`ignored override ${path} because it could not be loaded: ${String(error)}`)
    }
    if (!manifestMatchesAgent(manifest, id)) {
      return fallback(`ignored override ${path} because manifest id ${manifest.id} does not match ${id}`)
    }
    try {
      return { compiled: compileManifest(manifest), source: 'override', path, warning: null, cachedRemoteVersion, localOverrideShadowingRemote: shadowing }
    } catch (error) {
      return fallback(`ignored override ${path} because it could not be compiled: ${String(error)}`)
    }
  }

  /** herdr's `read_remote_manifest`: the cached remote manifest, or why it is not in force. */
  private readRemote(
    id: string,
    bundledManifest: AgentManifest,
    bundled: (warning: string | null, cachedRemoteVersion: string | null, shadowing: boolean) => LoadedManifest
  ): LoadedManifest | null {
    if (this.remoteStateRoot === null) return null
    const path = remoteManifestPath(this.remoteStateRoot, id)
    let text: string
    try {
      // The injected reader stands in for the whole filesystem in tests.
      if (!this.injectedRead && !existsSync(path)) return null
      text = this.read(path)
    } catch {
      return null
    }
    let manifest: AgentManifest
    let version: string
    try {
      const parsed = parseRemoteManifestForAgent(id, text)
      manifest = parsed.manifest
      version = parsed.version
    } catch (error) {
      return bundled(`ignored remote manifest ${path} because it could not be loaded: ${error instanceof Error ? error.message : String(error)}`, null, false)
    }
    if (bundledManifest.version !== null && compareManifestVersions(version, bundledManifest.version) < 0) {
      return bundled(
        `ignored remote manifest ${path} because cached version ${version} is older than bundled ${bundledManifest.version}`,
        version,
        false
      )
    }
    try {
      return { compiled: compileManifest(manifest), source: 'remote', path, warning: null, cachedRemoteVersion: version, localOverrideShadowingRemote: false }
    } catch (error) {
      return bundled(`ignored remote manifest ${path} because it could not be compiled: ${String(error)}`, null, false)
    }
  }
}
