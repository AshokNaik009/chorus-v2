/**
 * The daemon's background checks: remote agent-detection manifests
 * (`update.manifest_check`) and new versions (`update.version_check`).
 *
 * herdr's schedule (`src/app/mod.rs`, `runtime.rs`): one check at startup, then every
 * `AUTO_UPDATE_CHECK_INTERVAL` (30 minutes), each gated by its config key, and a key
 * turned on by a config reload checks at once. herdr turns both off for test apps and
 * debug builds (`AppPolicy.background_updates`); here `backgroundUpdatesAllowed` is
 * that policy, so a daemon spawned by a test never reaches for the network.
 */

import { join } from 'node:path'
import { cachedRemoteVersion, checkAndUpdate, recordCheckFailure, type ManifestRegistry } from '@leap-chorus/detect'

/** herdr's `AUTO_UPDATE_CHECK_INTERVAL`. */
export const AUTO_UPDATE_CHECK_INTERVAL_MS = 30 * 60 * 1000

/** herdr's `<state dir>/agent-detection`, under our data root. */
export function agentDetectionStateRoot(dataRoot: string): string {
  return join(dataRoot, 'agent-detection')
}

/**
 * herdr's `background_update_check_enabled` policy half: never under a test runner, and
 * `LEAP_CHORUS_BACKGROUND_UPDATES=0` turns the checks off (`=1` forces them on, which is
 * how a test of the checks themselves runs them).
 */
export function backgroundUpdatesAllowed(env: NodeJS.ProcessEnv = process.env): boolean {
  const flag = env['LEAP_CHORUS_BACKGROUND_UPDATES']
  if (flag === '1') return true
  if (flag === '0') return false
  return env['VITEST'] === undefined && env['NODE_ENV'] !== 'test'
}

export interface BackgroundUpdatesOptions {
  readonly env?: NodeJS.ProcessEnv
  readonly stateRoot: string
  readonly registry: ManifestRegistry
  /** The live `update.manifest_check`. */
  readonly manifestCheck: () => boolean
  /** Manifests changed on disk and were reloaded: detection should run again. */
  readonly onManifestsActivated: (agents: readonly string[]) => void
  readonly intervalMs?: number
}

export class BackgroundUpdates {
  private readonly allowed: boolean
  private manifestTimer: NodeJS.Timeout | null = null
  private manifestRunning = false
  private manifestEnabled = false
  private disposed = false

  constructor(private readonly options: BackgroundUpdatesOptions) {
    this.allowed = backgroundUpdatesAllowed(options.env)
  }

  /** Check now where enabled, then on herdr's interval. */
  start(): void {
    this.configChanged()
  }

  /** A config reload: a check that was just turned on runs at once; one turned off stops. */
  configChanged(): void {
    if (this.disposed) return
    const manifests = this.allowed && this.options.manifestCheck()
    if (manifests && !this.manifestEnabled) {
      this.manifestEnabled = true
      void this.checkManifests()
      this.manifestTimer = setInterval(() => void this.checkManifests(), this.options.intervalMs ?? AUTO_UPDATE_CHECK_INTERVAL_MS)
      this.manifestTimer.unref()
    } else if (!manifests && this.manifestEnabled) {
      this.manifestEnabled = false
      if (this.manifestTimer !== null) clearInterval(this.manifestTimer)
      this.manifestTimer = null
    }
  }

  /**
   * herdr's `auto_update` for manifests: fetch, then reload the agents whose cached
   * remote manifest is not the one loaded (`agents_needing_cache_reload`).
   */
  async checkManifests(): Promise<void> {
    if (this.manifestRunning || this.disposed) return
    this.manifestRunning = true
    try {
      const output = await checkAndUpdate({ stateRoot: this.options.stateRoot })
      if (this.disposed) return
      const activated = new Set(output.updated.map((commit) => commit.agent))
      for (const agent of output.checked) {
        const result = output.status.agents[agent]?.lastResult
        if (result !== 'current' && result !== 'updated') continue
        const loaded = this.options.registry.get(agent)?.cachedRemoteVersion ?? null
        if (loaded !== cachedRemoteVersion(this.options.stateRoot, agent)) activated.add(agent)
      }
      if (activated.size > 0) {
        this.options.registry.reload([...activated])
        this.options.onManifestsActivated([...activated])
      }
    } catch (error) {
      recordCheckFailure(this.options.stateRoot, error)
    } finally {
      this.manifestRunning = false
    }
  }

  dispose(): void {
    this.disposed = true
    if (this.manifestTimer !== null) clearInterval(this.manifestTimer)
    this.manifestTimer = null
  }
}
