/**
 * herdr's integration installer, for the fifteen targets whose integration is herdr's
 * own: pi, omp, codex, copilot, devin, droid, kimi, kilo, hermes, qodercli, qwen,
 * cursor, mastracode, antigravity-cli and grok. (claude and opencode keep this
 * project's installer, `install.ts`, whose hooks speak our protocol.)
 *
 * Ported from herdr's `src/integration/` (Apache-2.0, herdr e8d7d970): `env.rs` (where
 * each agent keeps its configuration), `targets.rs` (what is written and which entries
 * are added or removed), `config_edit.rs` (the JSON hook shapes, codex's and kimi's
 * TOML, hermes's YAML), `config_file.rs` (the guards around a user's own config file),
 * `registry.rs` (installed / outdated), `version.rs` and the messages in `actions.rs`.
 * Unix only, as this build is: the Windows command forms are not ported.
 *
 * The assets written are herdr's, unmodified (`herdr-assets.ts`). They report to
 * `$HERDR_SOCKET_PATH`, which every pane here has.
 *
 * The rule for an agent's own settings is herdr's: add exactly our entries, remove
 * only entries that run our hook, and leave everything else as it was.
 */

import { execFileSync } from 'node:child_process'
import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, readlinkSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, isAbsolute, join } from 'node:path'
import { writeFileDurable } from '../durable.js'
import { HERDR_INTEGRATION_ASSETS } from './herdr-assets.js'

/** Whose configuration is edited: a home directory and the variables that relocate an agent's. */
export interface TargetEnv {
  readonly home: string
  readonly env: NodeJS.ProcessEnv
}

/**
 * The real user's environment, or a sealed one: given `home`, nothing outside it is
 * consulted, so a test daemon cannot be pointed at a real agent's settings by a
 * variable it inherited.
 */
export function targetEnv(home?: string, env: NodeJS.ProcessEnv = process.env): TargetEnv {
  if (home !== undefined) return { home, env: {} }
  const fromEnv = env['HOME']
  return { home: fromEnv !== undefined && fromEnv.length > 0 ? fromEnv : homedir(), env }
}

export type HerdrTarget =
  | 'pi' | 'omp' | 'codex' | 'copilot' | 'devin' | 'droid' | 'kimi' | 'kilo' | 'hermes' | 'qodercli' | 'qwen' | 'cursor'
  | 'mastracode' | 'antigravity_cli' | 'grok'

// ---- herdr's constants (`src/integration/mod.rs`) ---------------------------------

const HOOK = 'herdr-agent-state.sh'
const HERMES_PLUGIN = 'herdr-agent-state'
const KIMI_BLOCK_BEGIN = '# >>> herdr kimi integration'
const KIMI_BLOCK_END = '# <<< herdr kimi integration'
const KIMI_MIN_VERSION = '0.14.0'
const KIMI_ASK = '^AskUserQuestion$'
const KIMI_OTHER = '^(?!AskUserQuestion$).*$'
const KIMI_HOOK_EVENTS: readonly (readonly [string, string | null, string])[] = [
  ['SessionStart', null, 'session'], ['UserPromptSubmit', null, 'working'], ['PreToolUse', KIMI_OTHER, 'working'],
  ['PreToolUse', KIMI_ASK, 'blocked'], ['PostToolUse', KIMI_ASK, 'working'], ['PostToolUseFailure', KIMI_ASK, 'working'],
  ['SubagentStart', null, 'working'], ['PreCompact', null, 'working'], ['PermissionRequest', null, 'blocked'],
  ['PermissionResult', null, 'working'], ['Stop', null, 'idle'], ['Interrupt', null, 'idle']
]
const COPILOT_HOOK_EVENTS = ['SessionStart']
const COPILOT_REMOVED_EVENTS = ['UserPromptSubmit', 'PreToolUse', 'PostToolUse', 'PostToolUseFailure', 'Stop', 'agentStop', 'SessionEnd', 'notification', 'sessionStart']
type Pair = readonly [event: string, action: string]
const DEVIN_HOOK_EVENTS: readonly Pair[] = [
  ['SessionStart', 'session'], ['UserPromptSubmit', 'session'], ['PreToolUse', 'session'], ['PostToolUse', 'session'],
  ['PermissionRequest', 'session'], ['Stop', 'session']
]
const DEVIN_REMOVED_EVENTS: readonly Pair[] = [
  ['UserPromptSubmit', 'working'], ['PreToolUse', 'working'], ['PostToolUse', 'working'], ['PermissionRequest', 'blocked'],
  ['Stop', 'idle'], ['SessionEnd', 'release']
]
const DROID_HOOK_EVENTS: readonly Pair[] = [['SessionStart', 'session']]
const DROID_REMOVED_EVENTS: readonly Pair[] = [
  ['SessionStart', 'idle'], ['UserPromptSubmit', 'working'], ['PreToolUse', 'working'], ['PostToolUse', 'working'],
  ['Notification', 'blocked'], ['Stop', 'idle'], ['SubagentStop', 'working'], ['PreCompact', 'working'], ['SessionEnd', 'release']
]
const QODERCLI_HOOK_EVENTS: readonly Pair[] = [['SessionStart', 'session']]
const QODERCLI_REMOVED_EVENTS: readonly Pair[] = [
  ['SessionStart', 'idle'], ['UserPromptSubmit', 'working'], ['PreToolUse', 'working'], ['PostToolUse', 'working'],
  ['PostToolUseFailure', 'working'], ['SubagentStart', 'working'], ['SubagentStop', 'working'], ['PreCompact', 'working'],
  ['Notification', 'blocked'], ['PermissionRequest', 'blocked'], ['Stop', 'idle'], ['SessionEnd', 'release']
]
const QWEN_HOOK_EVENTS: readonly Pair[] = [['SessionStart', 'session']]
const MASTRACODE_HOOK_EVENTS: readonly Pair[] = [
  ['SessionStart', 'session'], ['UserPromptSubmit', 'working'], ['AgentStart', 'working'], ['PreToolUse', 'working'],
  ['PermissionRequest', 'blocked'], ['PermissionResult', 'working'], ['SubagentStart', 'working'], ['SubagentEnd', 'working'],
  ['Interrupt', 'idle'], ['AgentEnd', 'idle'], ['Stop', 'idle']
]
const MASTRACODE_REMOVED_EVENTS: readonly Pair[] = [['SessionStart', 'idle'], ['SessionEnd', 'release']]
const ANTIGRAVITY_HOOK_EVENTS: readonly Pair[] = [['PreInvocation', 'session']]
const ANTIGRAVITY_BLOCK = 'herdr'

// ---- where each agent keeps its configuration (`env.rs`) --------------------------

const set = (t: TargetEnv, name: string): string | undefined => {
  const value = t.env[name]
  return value !== undefined && value.length > 0 ? value : undefined
}
function expandTilde(path: string, home: string): string {
  if (path === '~') return home
  if (path.startsWith('~/')) return join(home, path.slice(2))
  if (path.startsWith('~')) return join(home, path.slice(1))
  return path
}
function fromEnvOrHome(t: TargetEnv, variable: string, ...segments: string[]): string {
  const value = set(t, variable)
  return value !== undefined ? expandTilde(value, t.home) : join(t.home, ...segments)
}
const xdgConfig = (t: TargetEnv): string => set(t, 'XDG_CONFIG_HOME') ?? join(t.home, '.config')

const dirs = {
  piExtensions: (t: TargetEnv): string => join(fromEnvOrHome(t, 'PI_CODING_AGENT_DIR', '.pi', 'agent'), 'extensions'),
  ompExtensions: (t: TargetEnv): string => {
    const shared = set(t, 'PI_CODING_AGENT_DIR')
    if (shared !== undefined) return join(expandTilde(shared, t.home), 'extensions')
    return join(t.home, set(t, 'PI_CONFIG_DIR') ?? '.omp', 'agent', 'extensions')
  },
  codex: (t: TargetEnv): string => fromEnvOrHome(t, 'CODEX_HOME', '.codex'),
  kimi: (t: TargetEnv): string => fromEnvOrHome(t, 'KIMI_CODE_HOME', '.kimi-code'),
  copilot: (t: TargetEnv): string => fromEnvOrHome(t, 'COPILOT_HOME', '.copilot'),
  devin: (t: TargetEnv): string => {
    const xdg = set(t, 'XDG_CONFIG_HOME')
    return xdg !== undefined ? join(expandTilde(xdg, t.home), 'devin') : join(t.home, '.config', 'devin')
  },
  droid: (t: TargetEnv): string => join(t.home, '.factory'),
  kilo: (t: TargetEnv): string => join(xdgConfig(t), 'kilo'),
  hermes: (t: TargetEnv): string => fromEnvOrHome(t, 'HERMES_HOME', '.hermes'),
  qodercli: (t: TargetEnv): string => fromEnvOrHome(t, 'QODER_CONFIG_DIR', '.qoder'),
  qwen: (t: TargetEnv): string => fromEnvOrHome(t, 'QWEN_HOME', '.qwen'),
  cursor: (t: TargetEnv): string => fromEnvOrHome(t, 'CURSOR_CONFIG_DIR', '.cursor'),
  mastracode: (t: TargetEnv): string => join(t.home, '.mastracode'),
  antigravity: (t: TargetEnv): string => fromEnvOrHome(t, 'ANTIGRAVITY_CLI_CONFIG_DIR', '.gemini', 'config'),
  grok: (t: TargetEnv): string => {
    const config = set(t, 'GROK_CONFIG_DIR')
    return config !== undefined ? expandTilde(config, t.home) : fromEnvOrHome(t, 'GROK_HOME', '.grok')
  }
}
const hermesPluginDir = (t: TargetEnv): string => join(dirs.hermes(t), 'plugins', HERMES_PLUGIN)

/**
 * herdr's `integration_specs`: the file whose presence means "installed" and whose
 * `HERDR_INTEGRATION_VERSION` marker says how old it is, with the version this build
 * installs (taken from the asset itself, so the two cannot disagree).
 */
const SPECS: Readonly<Record<HerdrTarget, { readonly asset: string; readonly path: (t: TargetEnv) => string }>> = {
  pi: { asset: 'pi/herdr-agent-state.ts', path: (t) => join(dirs.piExtensions(t), 'herdr-agent-state.ts') },
  omp: { asset: 'omp/herdr-agent-state.ts', path: (t) => join(dirs.ompExtensions(t), 'herdr-omp-agent-state.ts') },
  codex: { asset: `codex/${HOOK}`, path: (t) => join(dirs.codex(t), HOOK) },
  copilot: { asset: `copilot/${HOOK}`, path: (t) => join(dirs.copilot(t), 'hooks', HOOK) },
  devin: { asset: `devin/${HOOK}`, path: (t) => join(dirs.devin(t), HOOK) },
  droid: { asset: `droid/${HOOK}`, path: (t) => join(dirs.droid(t), 'hooks', HOOK) },
  kimi: { asset: `kimi/${HOOK}`, path: (t) => join(dirs.kimi(t), 'hooks', HOOK) },
  kilo: { asset: 'kilo/herdr-agent-state.js', path: (t) => join(dirs.kilo(t), 'plugin', 'herdr-agent-state.js') },
  hermes: { asset: 'hermes/__init__.py', path: (t) => join(hermesPluginDir(t), '__init__.py') },
  qodercli: { asset: `qodercli/${HOOK}`, path: (t) => join(dirs.qodercli(t), 'hooks', HOOK) },
  qwen: { asset: 'qwen/herdr-agent-session.sh', path: (t) => join(dirs.qwen(t), 'hooks', 'herdr-agent-session.sh') },
  cursor: { asset: `cursor/${HOOK}`, path: (t) => join(dirs.cursor(t), HOOK) },
  mastracode: { asset: `mastracode/${HOOK}`, path: (t) => join(dirs.mastracode(t), 'hooks', HOOK) },
  antigravity_cli: { asset: `antigravity_cli/${HOOK}`, path: (t) => join(dirs.antigravity(t), 'hooks', HOOK) },
  grok: { asset: `grok/${HOOK}`, path: (t) => join(dirs.grok(t), 'hooks', HOOK) }
}

export function isHerdrTarget(target: string): target is HerdrTarget {
  return Object.hasOwn(SPECS, target)
}

function asset(name: string): string {
  const contents = HERDR_INTEGRATION_ASSETS[name]
  if (contents === undefined) throw new Error(`integration asset ${name} is missing from this build`)
  return contents
}

// ---- status (`registry.rs`) --------------------------------------------------------

/** herdr's `parse_integration_version`: the marker in a `#` or `//` comment line. */
export function parseIntegrationVersion(content: string): number | null {
  for (const line of content.split('\n')) {
    const marker = line.trim().replace(/^\/+/u, '').replace(/^#+/u, '').trim()
    if (!marker.startsWith('HERDR_INTEGRATION_VERSION=')) continue
    const value = marker.slice('HERDR_INTEGRATION_VERSION='.length).trim()
    if (/^\d+$/u.test(value)) return Number(value)
  }
  return null
}

export interface HerdrTargetStatus {
  readonly state: 'not_installed' | 'current' | 'outdated'
  readonly path: string
  readonly installedVersion: number | null
  readonly expectedVersion: number
}

const isFile = (path: string): boolean => {
  try {
    return statSync(path).isFile()
  } catch {
    return false
  }
}
const isDir = (path: string): boolean => {
  try {
    return statSync(path).isDirectory()
  } catch {
    return false
  }
}
const readOr = (path: string, fallback: string): string => (isFile(path) ? readFileSync(path, 'utf8') : fallback)

/** herdr's `integration_status_at`. */
export function herdrTargetStatus(target: HerdrTarget, t: TargetEnv): HerdrTargetStatus {
  const spec = SPECS[target]
  const path = spec.path(t)
  const expectedVersion = parseIntegrationVersion(asset(spec.asset)) ?? 0
  if (!isFile(path)) return { state: 'not_installed', path, installedVersion: null, expectedVersion }
  let installedVersion: number | null = null
  try {
    installedVersion = parseIntegrationVersion(readFileSync(path, 'utf8'))
  } catch {
    installedVersion = null
  }
  let state: 'current' | 'outdated' = installedVersion !== null && installedVersion >= expectedVersion ? 'current' : 'outdated'
  // Grok runs the hook only when herdr's own `hooks/herdr.json` registers it, so a
  // current script beside a missing or different config is a broken install.
  if (target === 'grok' && state === 'current') {
    try {
      const config: unknown = JSON.parse(readFileSync(join(dirname(path), 'herdr.json'), 'utf8'))
      if (!sameJson(config, grokHookConfig(path))) state = 'outdated'
    } catch {
      state = 'outdated'
    }
  }
  return { state, path, installedVersion, expectedVersion }
}

/** Structural equality, key order aside (herdr compares parsed `serde_json` values). */
function sameJson(a: unknown, b: unknown): boolean {
  if (Array.isArray(a) || Array.isArray(b)) {
    return Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((value, index) => sameJson(value, b[index]))
  }
  if (typeof a === 'object' && a !== null && typeof b === 'object' && b !== null) {
    const keys = Object.keys(a)
    return keys.length === Object.keys(b).length && keys.every((key) => sameJson((a as Json)[key], (b as Json)[key]))
  }
  return a === b
}

// ---- commands (`command.rs`) --------------------------------------------------------

const shellSingleQuote = (value: string): string => `'${value.replace(/'/gu, `'"'"'`)}'`

/** herdr's `hook_command` on Unix: `bash '<path>' [action]`. */
export function hookCommand(hookPath: string, action?: string): string {
  return `bash ${shellSingleQuote(hookPath)}${action === undefined ? '' : ` ${action}`}`
}

// ---- the guards around a user's own config (`config_file.rs`) -------------------------

/** herdr's `resolve_target`: follow symlinks (dangling ones too); refuse anything but a file. */
function resolveTarget(path: string): string {
  let current = path
  for (let hop = 0; hop < 40; hop++) {
    let stats
    try {
      stats = lstatSync(current)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return current
      throw error
    }
    if (stats.isSymbolicLink()) {
      const link = readlinkSync(current)
      current = isAbsolute(link) ? link : join(dirname(current), link)
      continue
    }
    if (!stats.isFile()) throw new Error(`cannot update ${path}: config is not a regular file`)
    return current
  }
  throw new Error(`cannot update ${path}: too many symbolic links`)
}

/** herdr's `check_config_target`: a config with several hard links is never replaced. */
function checkConfigTarget(path: string): void {
  let stats
  try {
    stats = statSync(path)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    stats = null
  }
  if (stats !== null && stats.isFile() && stats.nlink > 1) {
    throw new Error(`cannot update ${path}: config has multiple hard links; use a separate file or a symlink before retrying`)
  }
  resolveTarget(path)
}

function checkConfigTargets(dir: string, names: readonly string[]): void {
  for (const name of names) checkConfigTarget(join(dir, name))
}

/** herdr's `write_config`: replace the file a symlink points at, keeping its permissions. */
function writeConfig(path: string, contents: string): void {
  checkConfigTarget(path)
  const target = resolveTarget(path)
  let mode: number | undefined
  try {
    mode = statSync(target).mode & 0o777
  } catch {
    mode = undefined
  }
  writeFileDurable(target, contents, mode === undefined ? {} : { mode })
}

// ---- JSON hook shapes (`config_edit.rs`) ---------------------------------------------

type Json = Record<string, unknown>
const isObject = (value: unknown): value is Json => typeof value === 'object' && value !== null && !Array.isArray(value)
const pretty = (value: unknown): string => JSON.stringify(value, null, 2)

function readJson(path: string, fallback: Json): Json {
  if (!isFile(path)) return fallback
  try {
    return JSON.parse(readFileSync(path, 'utf8')) as Json
  } catch (error) {
    throw new Error(`failed to parse ${path}: ${error instanceof Error ? error.message : String(error)}`)
  }
}

function ensureHooksObject(settings: unknown, path: string, rootDescription: string, hooksDescription: string): Json {
  if (!isObject(settings)) throw new Error(`${rootDescription} at ${path} must be a JSON object`)
  if (settings['hooks'] === undefined) settings['hooks'] = {}
  const hooks = settings['hooks']
  if (!isObject(hooks)) throw new Error(`${hooksDescription} at ${path} must be a JSON object`)
  return hooks
}

function hooksObjectIfPresent(settings: unknown, path: string, rootDescription: string, hooksDescription: string): Json | null {
  if (!isObject(settings)) throw new Error(`${rootDescription} at ${path} must be a JSON object`)
  const hooks = settings['hooks']
  if (hooks === undefined) return null
  if (!isObject(hooks)) throw new Error(`${hooksDescription} at ${path} must be a JSON object`)
  return hooks
}

function entriesFor(hooks: Json, event: string, create: boolean): unknown[] | null {
  if (hooks[event] === undefined) {
    if (!create) return null
    hooks[event] = []
  }
  const entries = hooks[event]
  if (!Array.isArray(entries)) throw new Error(`hook entries for ${event} must be an array`)
  return entries
}

/** claude's and codex's nested shape: `{ matcher?, hooks: [{ type, command, timeout }] }`. */
function ensureCommandHook(hooks: Json, event: string, command: string, timeout: number, matcher?: string): void {
  const entries = entriesFor(hooks, event, true) as unknown[]
  const installed = entries.some((entry) => isObject(entry) && Array.isArray(entry['hooks']) &&
    entry['hooks'].some((hook) => isObject(hook) && hook['type'] === 'command' && hook['command'] === command))
  if (installed) return
  entries.push({ ...(matcher === undefined ? {} : { matcher }), hooks: [{ type: 'command', command, timeout }] })
}

function removeCommandHook(hooks: Json, event: string, command: string): boolean {
  const entries = entriesFor(hooks, event, false)
  if (entries === null) return false
  let removed = false
  const kept = entries.filter((entry) => {
    if (!isObject(entry) || !Array.isArray(entry['hooks'])) return true
    const before = entry['hooks'].length
    entry['hooks'] = entry['hooks'].filter((hook) => !(isObject(hook) && hook['type'] === 'command' && hook['command'] === command))
    if ((entry['hooks'] as unknown[]).length !== before) removed = true
    return (entry['hooks'] as unknown[]).length > 0
  })
  if (kept.length === 0) delete hooks[event]
  else hooks[event] = kept
  return removed
}

/** mastracode's flat shape: `{ type, command, timeout, description }`. */
function ensureFlatCommandHook(hooks: Json, event: string, command: string, timeoutMs: number): void {
  const entries = entriesFor(hooks, event, true) as unknown[]
  if (entries.some((entry) => isObject(entry) && entry['type'] === 'command' && entry['command'] === command)) return
  entries.push({ type: 'command', command, timeout: timeoutMs, description: 'Report MastraCode agent state to Herdr' })
}

function removeMatching(hooks: Json, event: string, matches: (entry: unknown) => boolean): boolean {
  const entries = entriesFor(hooks, event, false)
  if (entries === null) return false
  const kept = entries.filter((entry) => !matches(entry))
  if (kept.length === 0) delete hooks[event]
  else hooks[event] = kept
  return kept.length !== entries.length
}

const removeFlatCommandHook = (hooks: Json, event: string, command: string): boolean =>
  removeMatching(hooks, event, (entry) => isObject(entry) && entry['type'] === 'command' && entry['command'] === command)

/** copilot's direct shape: `{ type, matcher?, bash, timeoutSec }`. */
const directMatch = (entry: Json, command: string): boolean =>
  entry['command'] === command || entry['bash'] === command || entry['powershell'] === command

function ensureDirectCommandHook(hooks: Json, event: string, command: string, timeoutSec: number): void {
  const entries = entriesFor(hooks, event, true) as unknown[]
  const existing = entries.find((entry) => isObject(entry) && entry['type'] === 'command' && directMatch(entry, command))
  if (isObject(existing)) {
    delete existing['command']
    delete existing['powershell']
    delete existing['matcher']
    existing['bash'] = command
    existing['timeoutSec'] = timeoutSec
    return
  }
  entries.push({ type: 'command', bash: command, timeoutSec })
}

const removeDirectCommandHook = (hooks: Json, event: string, command: string): boolean =>
  removeMatching(hooks, event, (entry) => isObject(entry) && entry['type'] === 'command' && directMatch(entry, command))

/** cursor's minimal shape: `{ command }`. */
function ensureSimpleCommandHook(hooks: Json, event: string, command: string): void {
  const entries = entriesFor(hooks, event, true) as unknown[]
  if (entries.some((entry) => isObject(entry) && entry['command'] === command)) return
  entries.push({ command })
}

const removeSimpleCommandHook = (hooks: Json, event: string, command: string): boolean =>
  removeMatching(hooks, event, (entry) => isObject(entry) && entry['command'] === command)

// ---- TOML: codex's feature flag and kimi's block (`config_edit.rs`) ---------------------

function tomlTableHeader(line: string): string | null {
  const trimmed = line.trimStart()
  if (trimmed.startsWith('#') || !trimmed.startsWith('[')) return null
  const close = trimmed.startsWith('[[') ? trimmed.indexOf(']]') : trimmed.indexOf(']')
  if (close === -1) return null
  const end = close + (trimmed.startsWith('[[') ? 2 : 1)
  const rest = trimmed.slice(end).trimStart()
  if (rest.length > 0 && !rest.startsWith('#')) return null
  return trimmed.slice(0, end)
}

function isTomlKey(line: string, key: string): boolean {
  const trimmed = line.trim()
  if (trimmed.startsWith('#') || !trimmed.startsWith(key)) return false
  return trimmed.slice(key.length).trimStart().startsWith('=')
}

const lines = (content: string): string[] => (content.length === 0 ? [] : content.replace(/\n$/u, '').split('\n').map((line) => line.replace(/\r$/u, '')))
const joinLines = (all: readonly string[], trailingNewline: boolean): string => {
  const result = all.join('\n')
  return trailingNewline || result.length === 0 ? `${result}\n` : result
}

/** herdr's `build_codex_config_with_hooks`: `[features] hooks = true`, the old `codex_hooks` key gone. */
export function buildCodexConfigWithHooks(content: string): string {
  const all = lines(content)
  const trailingNewline = content.endsWith('\n')
  let inFeatures = false
  let featuresIndex: number | null = null
  let hooksIndex: number | null = null
  const deprecated: number[] = []
  all.forEach((line, index) => {
    const header = tomlTableHeader(line)
    if (header !== null) {
      inFeatures = header === '[features]'
      if (inFeatures && featuresIndex === null) featuresIndex = index
      return
    }
    if (!inFeatures) return
    if (isTomlKey(line, 'codex_hooks')) deprecated.push(index)
    else if (isTomlKey(line, 'hooks')) hooksIndex = index
  })
  if (hooksIndex !== null) all[hooksIndex] = 'hooks = true'
  for (const index of deprecated.reverse()) all.splice(index, 1)
  if (hooksIndex === null) {
    if (featuresIndex !== null) {
      all.splice(featuresIndex + 1, 0, 'hooks = true')
      return joinLines(all, trailingNewline)
    }
    let result = content.replace(/\n+$/u, '')
    if (result.length > 0) result += '\n\n'
    return `${result}[features]\nhooks = true\n`
  }
  return joinLines(all, trailingNewline)
}

function tomlBasicString(value: string): string {
  let out = '"'
  for (const ch of value) {
    const code = ch.codePointAt(0) as number
    if (ch === '"') out += '\\"'
    else if (ch === '\\') out += '\\\\'
    else if (ch === '\b') out += '\\b'
    else if (ch === '\t') out += '\\t'
    else if (ch === '\n') out += '\\n'
    else if (ch === '\f') out += '\\f'
    else if (ch === '\r') out += '\\r'
    else if (code <= 0x1f || code === 0x7f) out += `\\u${code.toString(16).toUpperCase().padStart(4, '0')}`
    else out += ch
  }
  return `${out}"`
}

/** herdr's `remove_kimi_config_block`: everything between herdr's two marker lines. */
export function removeKimiConfigBlock(content: string): string {
  const trailingNewline = content.endsWith('\n')
  const kept: string[] = []
  let inBlock = false
  let removed = false
  for (const line of lines(content)) {
    if (line.trim() === KIMI_BLOCK_BEGIN) {
      inBlock = true
      removed = true
      continue
    }
    if (inBlock) {
      if (line.trim() === KIMI_BLOCK_END) inBlock = false
      continue
    }
    kept.push(line)
  }
  if (!removed) return content
  let result = joinLines(kept, trailingNewline)
  while (result.endsWith('\n\n')) result = result.slice(0, -1)
  return result === '\n' ? '' : result
}

/** herdr's `build_kimi_config_with_hooks`: a marked block of `[[hooks]]` tables at the end. */
export function buildKimiConfigWithHooks(content: string, hookPath: string): string {
  let result = removeKimiConfigBlock(content).replace(/\n+$/u, '')
  if (result.length > 0) result += '\n\n'
  result += `${KIMI_BLOCK_BEGIN}\n`
  for (const [event, matcher, action] of KIMI_HOOK_EVENTS) {
    result += `[[hooks]]\nevent = ${tomlBasicString(event)}\n${matcher === null ? '' : `matcher = ${tomlBasicString(matcher)}\n`}command = ${tomlBasicString(hookCommand(hookPath, action))}\ntimeout = 10\n\n`
  }
  return `${result}${KIMI_BLOCK_END}\n`
}

// ---- YAML: hermes's `plugins.enabled` (`config_edit.rs`) --------------------------------

const yamlIndent = (line: string): number | null => {
  const trimmed = line.trimStart()
  return trimmed.length === 0 || trimmed.startsWith('#') ? null : line.length - trimmed.length
}
function yamlKeyName(line: string): string | null {
  const trimmed = line.trimStart()
  if (trimmed.length === 0 || trimmed.startsWith('#') || trimmed.startsWith('-')) return null
  const colon = trimmed.indexOf(':')
  if (colon === -1) return null
  const key = trimmed.slice(0, colon).trim()
  return key.length > 0 ? key : null
}
const yamlKeyAtIndent = (line: string, indent: number): string | null => (yamlIndent(line) === indent ? yamlKeyName(line) : null)
function yamlKeyValueAtIndent(line: string, indent: number, key: string): string | null {
  if (yamlIndent(line) !== indent) return null
  const trimmed = line.trimStart()
  if (trimmed.length === 0 || trimmed.startsWith('#') || trimmed.startsWith('-')) return null
  const colon = trimmed.indexOf(':')
  if (colon === -1 || trimmed.slice(0, colon).trim() !== key) return null
  return trimmed.slice(colon + 1).trim()
}
function yamlListItemValue(line: string): string | null {
  const trimmed = line.trim()
  if (!trimmed.startsWith('-')) return null
  const value = trimmed.slice(1)
  // A bare indicator is still a list item; its value may be on the next line.
  return value.length === 0 || value.startsWith(' ') ? value.trim() : null
}
const yamlListItemValueAtIndent = (line: string, indent: number): string | null => (yamlIndent(line) === indent ? yamlListItemValue(line) : null)

function yamlInlineComment(value: string): string | null {
  let quote: string | null = null
  let escaped = false
  for (let index = 0; index < value.length; index++) {
    const ch = value[index] as string
    if (quote !== null) {
      if (quote === '"' && ch === '\\' && !escaped) {
        escaped = true
        continue
      }
      if (ch === quote && !escaped) quote = null
      escaped = false
      continue
    }
    if (ch === '"' || ch === "'") quote = ch
    else if (ch === '#' && (index === 0 || /\s/u.test(value[index - 1] as string))) return value.slice(index)
  }
  return null
}
function stripYamlInlineComment(value: string): string {
  const comment = yamlInlineComment(value)
  return comment === null ? value : value.slice(0, value.length - comment.length).trimEnd()
}
function yamlScalarValue(value: string): string {
  const scalar = stripYamlInlineComment(value).trim()
  if (scalar.length >= 2 && ((scalar.startsWith('"') && scalar.endsWith('"')) || (scalar.startsWith("'") && scalar.endsWith("'")))) return scalar.slice(1, -1)
  return scalar
}
/** Separates leading anchor and tag properties from a node's actual content. */
function yamlNodeContent(value: string): string {
  let content = stripYamlInlineComment(value).trim()
  while (content.startsWith('&') || content.startsWith('!')) {
    const space = content.search(/\s/u)
    content = space === -1 ? '' : content.slice(space).trimStart()
  }
  return content
}
function yamlFlowSequenceItems(value: string): string[] | null {
  const content = yamlNodeContent(value)
  if (!content.startsWith('[') || !content.endsWith(']')) return null
  const inner = content.slice(1, -1).trim()
  if (inner.length === 0) return []
  const items: string[] = []
  let current = ''
  let quote: string | null = null
  let escaped = false
  for (const ch of inner) {
    if (quote !== null) {
      current += ch
      if (quote === '"' && ch === '\\' && !escaped) {
        escaped = true
        continue
      }
      if (ch === quote && !escaped) quote = null
      escaped = false
      continue
    }
    if (ch === '"' || ch === "'") {
      quote = ch
      current += ch
    } else if (ch === ',') {
      items.push(current.trim())
      current = ''
    } else current += ch
  }
  if (quote !== null) return null
  items.push(current.trim())
  return items
}
const withYamlInlineComment = (line: string, comment: string | null): string => (comment === null ? line : `${line} ${comment.trimEnd()}`)

/** Matches a direct scalar, inline or below a bare indicator; anything more is not the plugin. */
function yamlListItemMatches(item: readonly string[], indent: number, value: string): boolean {
  const first = item[0] === undefined ? null : yamlListItemValueAtIndent(item[0], indent)
  if (first === null) return false
  const continuation = item.slice(1).filter((line) => yamlIndent(line) !== null)
  let scalar = first
  let rest = continuation
  if (stripYamlInlineComment(first).length === 0) {
    const line = continuation[0]
    if (line === undefined) return false
    const depth = yamlIndent(line)
    if (depth === null || depth <= indent) return false
    scalar = line.trim()
    rest = continuation.slice(1)
  }
  return rest.length === 0 && yamlScalarValue(scalar) === value
}

/**
 * herdr's `update_hermes_enabled_plugin`: add or remove `herdr-agent-state` in a flat
 * `plugins` list or a mapped `plugins.enabled` one, block or flow style. Unrelated
 * entries and comments stay, and repeating the operation changes nothing.
 */
export function updateHermesEnabledPlugin(content: string, enabled: boolean): string {
  const trailingNewline = content.endsWith('\n')
  const all = lines(content)
  const pluginsIndex = all.findIndex((line) => yamlKeyAtIndent(line, 0) === 'plugins')
  if (pluginsIndex === -1) {
    if (!enabled) return content
    let result = content.replace(/\n+$/u, '')
    if (result.length > 0) result += '\n'
    return `${result}plugins:\n  enabled:\n    - ${HERMES_PLUGIN}\n`
  }
  let pluginsEnd = all.length
  for (let index = pluginsIndex + 1; index < all.length; index++) {
    if (yamlIndent(all[index] as string) === 0 && yamlKeyName(all[index] as string) !== null) {
      pluginsEnd = index
      break
    }
  }
  const range = (from: number, to: number): number[] => Array.from({ length: Math.max(0, to - from) }, (_, offset) => from + offset)
  const firstChild = range(pluginsIndex + 1, pluginsEnd).find((index) => yamlIndent(all[index] as string) !== null)
  // A list under `disabled` (or another mapping member) is not the flat plugins list:
  // classify the owner's first child before looking for sequence items.
  const flatSequence = firstChild !== undefined && yamlListItemValue(all[firstChild] as string) !== null
  const childIndent = firstChild === undefined ? null : yamlIndent(all[firstChild] as string)
  const mappingIndent = childIndent !== null && childIndent > 0 ? childIndent : 2
  const enabledIndex = flatSequence ? undefined : range(pluginsIndex + 1, pluginsEnd).find((index) => yamlKeyAtIndent(all[index] as string, mappingIndent) === 'enabled')
  const pluginsValue = yamlKeyValueAtIndent(all[pluginsIndex] as string, 0, 'plugins')
  const pluginsFlow = pluginsValue === null ? null : yamlFlowSequenceItems(pluginsValue)

  let keyIndex: number
  let keyIndent: number
  let key: string
  let flowItems: string[] | null
  if (enabledIndex !== undefined) {
    const value = yamlKeyValueAtIndent(all[enabledIndex] as string, mappingIndent, 'enabled')
    keyIndex = enabledIndex
    keyIndent = mappingIndent
    key = 'enabled'
    flowItems = value === null ? null : yamlFlowSequenceItems(value)
  } else if (flatSequence || pluginsFlow !== null) {
    keyIndex = pluginsIndex
    keyIndent = 0
    key = 'plugins'
    flowItems = pluginsFlow
  } else {
    if (!enabled) return content
    const indent = ' '.repeat(mappingIndent)
    all.splice(pluginsIndex + 1, 0, `${indent}enabled:`, `${indent}  - ${HERMES_PLUGIN}`)
    return joinLines(all, trailingNewline)
  }

  if (flowItems !== null) {
    const has = flowItems.some((item) => yamlScalarValue(item) === HERMES_PLUGIN)
    if (enabled === has) return content
    const items = enabled ? [HERMES_PLUGIN, ...flowItems] : flowItems.filter((item) => yamlScalarValue(item) !== HERMES_PLUGIN)
    const comment = yamlInlineComment(all[keyIndex] as string)
    const header = stripYamlInlineComment(all[keyIndex] as string).trimEnd()
    const value = yamlKeyValueAtIndent(header, keyIndent, key)
    const node = value === null ? '' : yamlNodeContent(value)
    const prefix = header.slice(0, header.length - node.length).trimEnd()
    // Only the header belongs to a flow sequence; following comments stay.
    const replacement = items.length === 0
      ? [withYamlInlineComment(`${prefix} []`, comment)]
      : [withYamlInlineComment(prefix, comment), ...items.map((item) => `${' '.repeat(keyIndent)}  - ${item}`)]
    all.splice(keyIndex, 1, ...replacement)
    return joinLines(all, trailingNewline)
  }

  // A block sequence: its direct items, YAML's indentless form included.
  const start = keyIndex + 1
  const end = range(start, pluginsEnd).find((index) => {
    const indent = yamlIndent(all[index] as string)
    return indent !== null && (indent < keyIndent || (indent === keyIndent && yamlListItemValue(all[index] as string) === null))
  }) ?? pluginsEnd
  const firstItem = range(start, end).find((index) => yamlIndent(all[index] as string) !== null)
  const sequenceIndent = firstItem === undefined ? keyIndent + 2 : (yamlIndent(all[firstItem] as string) as number)
  const starts = range(start, end).filter((index) => yamlListItemValueAtIndent(all[index] as string, sequenceIndent) !== null)
  const items = starts.map((from, index) => ({ from, to: starts[index + 1] ?? end }))
  const matches = items.filter((item) => yamlListItemMatches(all.slice(item.from, item.to), sequenceIndent, HERMES_PLUGIN))
  if (enabled === matches.length > 0) return content
  if (enabled) {
    all.splice(keyIndex + 1, 0, `${' '.repeat(sequenceIndent)}- ${HERMES_PLUGIN}`)
    return joinLines(all, trailingNewline)
  }
  // Keep node properties and the sequence type, so aliases still refer to an empty
  // list and a reinstall can reuse the header.
  const headerValue = yamlKeyValueAtIndent(all[keyIndex] as string, keyIndent, key)
  if (matches.length === items.length && headerValue !== null && yamlNodeContent(headerValue).length === 0) {
    all[keyIndex] = withYamlInlineComment(`${stripYamlInlineComment(all[keyIndex] as string).trimEnd()} []`, yamlInlineComment(all[keyIndex] as string))
  }
  for (const item of [...matches].reverse()) {
    for (let index = item.to - 1; index >= item.from; index--) {
      // Remove the indicator and scalar; standalone comments and blank lines stay.
      if (yamlIndent(all[index] as string) !== null) all.splice(index, 1)
    }
  }
  return joinLines(all, trailingNewline)
}

// ---- files -----------------------------------------------------------------------------

function writeExecutable(path: string, contents: string): void {
  writeFileSync(path, contents)
  chmodSync(path, 0o755)
}
function removeFileIfExists(path: string): boolean {
  try {
    rmSync(path)
    return true
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false
    throw error
  }
}
function requireDir(dir: string, message: string): void {
  if (!isDir(dir)) throw new Error(message)
}
/** herdr's `ensure_extension_dir`: created when its parent is there, else the agent is not installed. */
function ensureExtensionDir(dir: string, agent: string): void {
  if (isDir(dir)) return
  if (isDir(dirname(dir))) {
    mkdirSync(dir, { recursive: true })
    return
  }
  throw new Error(`${agent} extension directory not found at ${dir}. install ${agent} first`)
}

// ---- kimi's version floor (`version.rs`) -----------------------------------------------

function versionTriple(text: string): [number, number, number] | null {
  for (const token of text.split(/\s+/u)) {
    const match = /^v*(\d+)\.(\d+)(?:\.(\d+))?/u.exec(token)
    if (match !== null) return [Number(match[1]), Number(match[2]), Number(match[3] ?? '0')]
  }
  return null
}

/** herdr's `enforce_agent_version` for kimi: a warning when it cannot tell, an error when too old. */
function kimiVersionWarning(t: TargetEnv): string | null {
  const need = `hooks require kimi code ${KIMI_MIN_VERSION} or newer`
  let output: string
  try {
    output = execFileSync('kimi', ['--version'], { encoding: 'utf8', timeout: 10_000, stdio: ['ignore', 'pipe', 'ignore'], env: { ...process.env, ...t.env, HOME: t.home } })
  } catch {
    return `warning: could not run \`kimi --version\` to verify the installed version; ${need}`
  }
  const found = versionTriple(output)
  if (found === null) return `warning: could not parse the kimi code version from \`kimi --version\` output; hooks require kimi code ${KIMI_MIN_VERSION} or newer`
  const required = versionTriple(KIMI_MIN_VERSION) as [number, number, number]
  const older = found[0] !== required[0] ? found[0] < required[0] : found[1] !== required[1] ? found[1] < required[1] : found[2] < required[2]
  if (older) {
    throw new Error(`kimi code ${found.join('.')} is too old: herdr hooks require kimi code ${KIMI_MIN_VERSION} or newer. upgrade kimi code, then re-run install`)
  }
  return null
}

// ---- install (`targets.rs`, messages from `actions.rs`) ---------------------------------

function grokHookConfig(hookPath: string): Json {
  return { hooks: { SessionStart: [{ hooks: [{ type: 'command', command: `sh ${shellSingleQuote(hookPath)} session`, timeout: 10 }] }] } }
}

/** The nested-hook targets: write the script, then swap our entries in the settings file. */
function installNested(options: {
  dir: string; missing: string; hookPath: string; assetName: string; settingsName: string; fallback: Json
  root: string; hooksName: string; removed: readonly Pair[]; events: readonly Pair[]; timeout: number; matcher?: string
  removeBare?: readonly string[]; before?: (settings: Json) => void
}): string {
  checkConfigTargets(options.dir, [options.settingsName])
  requireDir(options.dir, options.missing)
  mkdirSync(dirname(options.hookPath), { recursive: true })
  writeExecutable(options.hookPath, asset(options.assetName))
  const settingsPath = join(options.dir, options.settingsName)
  const settings = readJson(settingsPath, options.fallback)
  options.before?.(settings)
  const hooks = ensureHooksObject(settings, settingsPath, options.root, options.hooksName)
  for (const event of options.removeBare ?? []) removeCommandHook(hooks, event, hookCommand(options.hookPath))
  for (const [event, action] of [...options.removed, ...options.events]) removeCommandHook(hooks, event, hookCommand(options.hookPath, action))
  for (const [event, action] of options.events) ensureCommandHook(hooks, event, hookCommand(options.hookPath, action), options.timeout, options.matcher)
  writeConfig(settingsPath, pretty(settings))
  return settingsPath
}

/** herdr's `install_target`: the messages it prints, in its words. Throws herdr's error. */
export function installHerdrTarget(target: HerdrTarget, t: TargetEnv): string[] {
  const hookPath = SPECS[target].path(t)
  const assetName = SPECS[target].asset
  switch (target) {
    case 'pi': {
      ensureExtensionDir(dirname(hookPath), 'pi')
      writeFileSync(hookPath, asset(assetName))
      return [`installed pi integration to ${hookPath}`]
    }
    case 'omp': {
      const dir = dirname(hookPath)
      if (dir === dirs.piExtensions(t)) {
        throw new Error(`Pi and OMP resolve to the same extension directory at ${dir}; configure separate agent directories before installing OMP`)
      }
      ensureExtensionDir(dir, 'omp')
      const messages: string[] = []
      // An older herdr put pi's extension here; it would report omp as pi.
      const legacy = join(dir, 'herdr-agent-state.ts')
      if (isFile(legacy) && readFileSync(legacy, 'utf8').includes('HERDR_INTEGRATION_ID=pi')) {
        rmSync(legacy)
        messages.push(`removed legacy pi integration from omp extension directory at ${legacy}`)
      }
      writeFileSync(hookPath, asset(assetName))
      return [...messages, `installed omp integration to ${hookPath}`]
    }
    case 'codex': {
      const dir = dirs.codex(t)
      checkConfigTargets(dir, ['hooks.json', 'config.toml'])
      requireDir(dir, `codex config directory not found at ${dir}. install codex first`)
      writeExecutable(hookPath, asset(assetName))
      const hooksPath = join(dir, 'hooks.json')
      const file = readJson(hooksPath, {})
      const hooks = ensureHooksObject(file, hooksPath, 'codex hooks file', 'codex hooks file hooks')
      for (const [event, action] of [['PermissionRequest', 'blocked'], ['SessionStart', 'idle'], ['UserPromptSubmit', 'working'], ['PreToolUse', 'working'], ['Stop', 'idle'], ['Interrupt', 'idle'], ['SessionStart', 'session']] as const) {
        removeCommandHook(hooks, event, hookCommand(hookPath, action))
      }
      ensureCommandHook(hooks, 'SessionStart', hookCommand(hookPath, 'session'), 10)
      writeConfig(hooksPath, pretty(file))
      const configPath = join(dir, 'config.toml')
      const existing = readOr(configPath, '')
      const next = buildCodexConfigWithHooks(existing)
      if (next !== existing) writeConfig(configPath, next)
      return [`installed codex integration hook to ${hookPath}`, `ensured codex hooks at ${hooksPath}`, `ensured codex config at ${configPath}`]
    }
    case 'kimi': {
      const warning = kimiVersionWarning(t)
      const dir = dirs.kimi(t)
      checkConfigTargets(dir, ['config.toml'])
      requireDir(dir, `kimi code config directory not found at ${dir}. install kimi code first`)
      mkdirSync(dirname(hookPath), { recursive: true })
      writeExecutable(hookPath, asset(assetName))
      const configPath = join(dir, 'config.toml')
      const existing = readOr(configPath, '')
      const next = buildKimiConfigWithHooks(existing, hookPath)
      if (next !== existing) writeConfig(configPath, next)
      return [`installed kimi integration hook to ${hookPath}`, `ensured kimi config at ${configPath}`, `requires kimi code ${KIMI_MIN_VERSION} or newer`, ...(warning === null ? [] : [warning])]
    }
    case 'copilot': {
      const dir = dirs.copilot(t)
      checkConfigTargets(dir, ['settings.json'])
      requireDir(dir, `copilot config directory not found at ${dir}. install github copilot cli first`)
      mkdirSync(dirname(hookPath), { recursive: true })
      writeExecutable(hookPath, asset(assetName))
      const settingsPath = join(dir, 'settings.json')
      const settings = readJson(settingsPath, {})
      const hooks = ensureHooksObject(settings, settingsPath, 'copilot settings', 'copilot settings hooks')
      const command = hookCommand(hookPath)
      for (const event of [...COPILOT_REMOVED_EVENTS, ...COPILOT_HOOK_EVENTS]) removeDirectCommandHook(hooks, event, command)
      for (const event of COPILOT_HOOK_EVENTS) ensureDirectCommandHook(hooks, event, command, 10)
      writeConfig(settingsPath, pretty(settings))
      return [`installed copilot integration hook to ${hookPath}`, `ensured copilot settings at ${settingsPath}`]
    }
    case 'devin': {
      const dir = dirs.devin(t)
      const settingsPath = installNested({
        dir, missing: `devin config directory not found at ${dir}. install devin cli first`, hookPath, assetName, settingsName: 'config.json',
        fallback: {}, root: 'devin settings', hooksName: 'devin settings hooks', removed: DEVIN_REMOVED_EVENTS, events: DEVIN_HOOK_EVENTS, timeout: 10
      })
      return [`installed devin integration hook to ${hookPath}`, `ensured devin settings at ${settingsPath}`]
    }
    case 'droid': {
      const dir = dirs.droid(t)
      checkConfigTargets(dir, ['hooks.json'])
      const settingsPath = installNested({
        dir, missing: `droid config directory not found at ${dir}. install droid first`, hookPath, assetName, settingsName: 'settings.json',
        fallback: {}, root: 'droid settings', hooksName: 'droid settings hooks', removed: DROID_REMOVED_EVENTS, events: DROID_HOOK_EVENTS,
        timeout: 10, removeBare: ['SessionStart']
      })
      const messages = [`installed droid integration hook to ${hookPath}`, `ensured droid hooks at ${settingsPath}`]
      // An older herdr registered itself in `hooks.json`; those entries are taken out.
      const legacyPath = join(dir, 'hooks.json')
      if (isFile(legacyPath)) {
        const file = readJson(legacyPath, {})
        const hooks = hooksObjectIfPresent(file, legacyPath, 'droid hooks file', 'droid hooks file hooks')
        if (hooks !== null && removeDroidEntries(hooks, hookPath)) {
          writeConfig(legacyPath, pretty(file))
          messages.push(`removed legacy herdr droid hook entries from ${legacyPath}`)
        }
      }
      return messages
    }
    case 'kilo': {
      const dir = dirs.kilo(t)
      requireDir(dir, `kilo config directory not found at ${dir}. install kilo first`)
      mkdirSync(dirname(hookPath), { recursive: true })
      writeFileSync(hookPath, asset(assetName))
      return [`installed kilo integration plugin to ${hookPath}`]
    }
    case 'hermes': {
      const dir = dirs.hermes(t)
      checkConfigTargets(dir, ['config.yaml'])
      requireDir(dir, `hermes config directory not found at ${dir}. install hermes agent first`)
      const pluginDir = hermesPluginDir(t)
      mkdirSync(pluginDir, { recursive: true })
      writeFileSync(join(pluginDir, 'plugin.yaml'), asset('hermes/plugin.yaml'))
      writeFileSync(join(pluginDir, '__init__.py'), asset('hermes/__init__.py'))
      const configPath = join(dir, 'config.yaml')
      const existing = readOr(configPath, '')
      const next = updateHermesEnabledPlugin(existing, true)
      if (next !== existing) writeConfig(configPath, next)
      return [`installed hermes integration plugin to ${pluginDir}`, `enabled hermes plugin in ${configPath}`]
    }
    case 'qodercli': {
      const dir = dirs.qodercli(t)
      const settingsPath = installNested({
        dir, missing: `qodercli config directory not found at ${dir}. install qodercli first`, hookPath, assetName, settingsName: 'settings.json',
        fallback: {}, root: 'qodercli settings', hooksName: 'qodercli settings hooks', removed: QODERCLI_REMOVED_EVENTS, events: QODERCLI_HOOK_EVENTS,
        timeout: 10, matcher: '*'
      })
      return [`installed qodercli integration hook to ${hookPath}`, `ensured qodercli settings at ${settingsPath}`]
    }
    case 'qwen': {
      const dir = dirs.qwen(t)
      const settingsPath = installNested({
        dir, missing: `qwen code config directory not found at ${dir}. install qwen code first`, hookPath, assetName, settingsName: 'settings.json',
        fallback: {}, root: 'qwen settings', hooksName: 'qwen settings hooks', removed: [], events: QWEN_HOOK_EVENTS, timeout: 10_000, matcher: '*'
      })
      return [`installed qwen integration hook to ${hookPath}`, `ensured qwen settings at ${settingsPath}`]
    }
    case 'cursor': {
      const dir = dirs.cursor(t)
      checkConfigTargets(dir, ['hooks.json'])
      requireDir(dir, `cursor config directory not found at ${dir}. install cursor agent cli first`)
      writeExecutable(hookPath, asset(assetName))
      const hooksPath = join(dir, 'hooks.json')
      const file = readJson(hooksPath, { version: 1 })
      if (!isObject(file)) throw new Error(`cursor hooks file at ${hooksPath} must be a JSON object`)
      if (file['version'] === undefined) file['version'] = 1
      const hooks = ensureHooksObject(file, hooksPath, 'cursor hooks file', 'cursor hooks file hooks')
      const command = hookCommand(hookPath, 'session')
      for (const event of ['beforeSubmitPrompt', 'beforeShellExecution', 'beforeMCPExecution', 'stop', 'sessionEnd']) removeSimpleCommandHook(hooks, event, command)
      ensureSimpleCommandHook(hooks, 'sessionStart', command)
      writeConfig(hooksPath, pretty(file))
      return [`installed cursor integration hook to ${hookPath}`, `updated cursor hooks at ${hooksPath}`]
    }
    case 'mastracode': {
      const dir = dirs.mastracode(t)
      checkConfigTargets(dir, ['hooks.json'])
      mkdirSync(dirname(hookPath), { recursive: true })
      writeExecutable(hookPath, asset(assetName))
      const hooksPath = join(dir, 'hooks.json')
      const hooks = readJson(hooksPath, {})
      if (!isObject(hooks)) throw new Error(`mastracode hooks file at ${hooksPath} must be a JSON object`)
      for (const [event, action] of [...MASTRACODE_REMOVED_EVENTS, ...MASTRACODE_HOOK_EVENTS]) removeFlatCommandHook(hooks, event, hookCommand(hookPath, action))
      for (const [event, action] of MASTRACODE_HOOK_EVENTS) ensureFlatCommandHook(hooks, event, hookCommand(hookPath, action), 10_000)
      writeConfig(hooksPath, pretty(hooks))
      return [`installed mastracode integration hook to ${hookPath}`, `ensured mastracode hooks at ${hooksPath}`]
    }
    case 'antigravity_cli': {
      const dir = dirs.antigravity(t)
      checkConfigTargets(dir, ['hooks.json'])
      requireDir(dir, `antigravity cli config directory not found at ${dir}. install antigravity cli first`)
      mkdirSync(dirname(hookPath), { recursive: true })
      writeExecutable(hookPath, asset(assetName))
      const hooksPath = join(dir, 'hooks.json')
      const hooks = readJson(hooksPath, {})
      if (!isObject(hooks)) throw new Error(`antigravity cli hooks file at ${hooksPath} must be a JSON object`)
      // The block is herdr's own: rewritten whole, every other named hook untouched.
      hooks[ANTIGRAVITY_BLOCK] = Object.fromEntries(ANTIGRAVITY_HOOK_EVENTS.map(([event, action]) => [event, [{ type: 'command', command: hookCommand(hookPath, action), timeout: 10 }]]))
      writeConfig(hooksPath, pretty(hooks))
      return [`installed antigravity-cli integration hook to ${hookPath}`, `ensured antigravity-cli hooks at ${hooksPath}`]
    }
    case 'grok': {
      const dir = dirs.grok(t)
      requireDir(dir, `grok config directory not found at ${dir}. install grok cli first`)
      // Grok merges every `hooks/*.json`, so herdr owns one file there and edits no other.
      mkdirSync(dirname(hookPath), { recursive: true })
      writeExecutable(hookPath, asset(assetName))
      const configPath = join(dirname(hookPath), 'herdr.json')
      writeFileSync(configPath, pretty(grokHookConfig(hookPath)))
      return [`installed grok integration hook to ${hookPath}`, `registered grok hook config at ${configPath}`]
    }
  }
}

function removeDroidEntries(hooks: Json, hookPath: string): boolean {
  let removed = removeCommandHook(hooks, 'SessionStart', hookCommand(hookPath))
  for (const [event, action] of [...DROID_REMOVED_EVENTS, ...DROID_HOOK_EVENTS]) removed = removeCommandHook(hooks, event, hookCommand(hookPath, action)) || removed
  return removed
}

// ---- uninstall ---------------------------------------------------------------------------

/** Take our nested entries out of a settings file, when it exists. */
function uninstallNested(settingsPath: string, root: string, hooksName: string, hookPath: string, pairs: readonly Pair[]): boolean {
  if (!isFile(settingsPath)) return false
  const settings = readJson(settingsPath, {})
  const hooks = hooksObjectIfPresent(settings, settingsPath, root, hooksName)
  if (hooks === null) return false
  let updated = false
  for (const [event, action] of pairs) updated = removeCommandHook(hooks, event, hookCommand(hookPath, action)) || updated
  if (updated) writeConfig(settingsPath, pretty(settings))
  return updated
}

const hookLine = (label: string, removed: boolean, path: string): string => (removed ? `removed ${label} hook at ${path}` : `no ${label} hook found at ${path}`)
const entriesLine = (label: string, updated: boolean, path: string): string =>
  updated ? `removed herdr ${label} hook entries from ${path}` : `no herdr ${label} hook entries found in ${path}`

/** herdr's `uninstall_target`: the messages it prints, in its words. */
export function uninstallHerdrTarget(target: HerdrTarget, t: TargetEnv): string[] {
  const hookPath = SPECS[target].path(t)
  switch (target) {
    case 'pi':
    case 'omp':
      return [removeFileIfExists(hookPath) ? `removed ${target} integration extension at ${hookPath}` : `no ${target} integration extension found at ${hookPath}`]
    case 'kilo':
      return [removeFileIfExists(hookPath) ? `removed kilo integration plugin at ${hookPath}` : `no kilo integration plugin found at ${hookPath}`]
    case 'codex': {
      const dir = dirs.codex(t)
      checkConfigTargets(dir, ['hooks.json'])
      const hooksPath = join(dir, 'hooks.json')
      const updated = uninstallNested(hooksPath, 'codex hooks file', 'codex hooks file hooks', hookPath, [
        ['SessionStart', 'idle'], ['SessionStart', 'session'], ['UserPromptSubmit', 'working'], ['PreToolUse', 'working'],
        ['PermissionRequest', 'blocked'], ['Stop', 'idle'], ['Interrupt', 'idle']
      ])
      return [hookLine('codex', removeFileIfExists(hookPath), hookPath), entriesLine('codex', updated, hooksPath), `left codex config unchanged at ${join(dir, 'config.toml')}`]
    }
    case 'kimi': {
      const dir = dirs.kimi(t)
      checkConfigTargets(dir, ['config.toml'])
      const configPath = join(dir, 'config.toml')
      let updated = false
      if (isFile(configPath)) {
        const existing = readFileSync(configPath, 'utf8')
        const next = removeKimiConfigBlock(existing)
        if (next !== existing) {
          writeConfig(configPath, next)
          updated = true
        }
      }
      return [hookLine('kimi', removeFileIfExists(hookPath), hookPath), entriesLine('kimi', updated, configPath)]
    }
    case 'copilot': {
      const dir = dirs.copilot(t)
      checkConfigTargets(dir, ['settings.json'])
      const settingsPath = join(dir, 'settings.json')
      let updated = false
      if (isFile(settingsPath)) {
        const settings = readJson(settingsPath, {})
        const hooks = hooksObjectIfPresent(settings, settingsPath, 'copilot settings', 'copilot settings hooks')
        if (hooks !== null) {
          for (const event of [...COPILOT_HOOK_EVENTS, ...COPILOT_REMOVED_EVENTS]) updated = removeDirectCommandHook(hooks, event, hookCommand(hookPath)) || updated
        }
        if (updated) writeConfig(settingsPath, pretty(settings))
      }
      return [hookLine('copilot', removeFileIfExists(hookPath), hookPath), entriesLine('copilot', updated, settingsPath)]
    }
    case 'devin': {
      const dir = dirs.devin(t)
      checkConfigTargets(dir, ['config.json'])
      const settingsPath = join(dir, 'config.json')
      const updated = uninstallNested(settingsPath, 'devin settings', 'devin settings hooks', hookPath, [...DEVIN_REMOVED_EVENTS, ...DEVIN_HOOK_EVENTS])
      return [hookLine('devin', removeFileIfExists(hookPath), hookPath), entriesLine('devin', updated, settingsPath)]
    }
    case 'droid': {
      const dir = dirs.droid(t)
      checkConfigTargets(dir, ['settings.json', 'hooks.json'])
      const sweep = (path: string, root: string, name: string): boolean => {
        if (!isFile(path)) return false
        const file = readJson(path, {})
        const hooks = hooksObjectIfPresent(file, path, root, name)
        const updated = hooks !== null && removeDroidEntries(hooks, hookPath)
        if (updated) writeConfig(path, pretty(file))
        return updated
      }
      const hooksPath = join(dir, 'hooks.json')
      const settingsPath = join(dir, 'settings.json')
      const updatedHooks = sweep(hooksPath, 'droid hooks file', 'droid hooks file hooks')
      const updatedSettings = sweep(settingsPath, 'droid settings', 'droid settings hooks')
      return [
        hookLine('droid', removeFileIfExists(hookPath), hookPath),
        updatedHooks ? `removed legacy herdr droid hook entries from ${hooksPath}` : `no legacy herdr droid hook entries found in ${hooksPath}`,
        entriesLine('droid', updatedSettings, settingsPath)
      ]
    }
    case 'hermes': {
      const dir = dirs.hermes(t)
      checkConfigTargets(dir, ['config.yaml'])
      const pluginDir = hermesPluginDir(t)
      const configPath = join(dir, 'config.yaml')
      const removedDir = existsSync(pluginDir)
      if (removedDir) rmSync(pluginDir, { recursive: true, force: true })
      let updated = false
      if (isFile(configPath)) {
        const existing = readFileSync(configPath, 'utf8')
        const next = updateHermesEnabledPlugin(existing, false)
        if (next !== existing) {
          writeConfig(configPath, next)
          updated = true
        }
      }
      return [
        removedDir ? `removed hermes integration plugin at ${pluginDir}` : `no hermes integration plugin found at ${pluginDir}`,
        updated ? `disabled hermes plugin in ${configPath}` : `no hermes plugin entry found in ${configPath}`
      ]
    }
    case 'qodercli': {
      const dir = dirs.qodercli(t)
      checkConfigTargets(dir, ['settings.json'])
      const settingsPath = join(dir, 'settings.json')
      const updated = uninstallNested(settingsPath, 'qodercli settings', 'qodercli settings hooks', hookPath, [...QODERCLI_REMOVED_EVENTS, ...QODERCLI_HOOK_EVENTS])
      return [hookLine('qodercli', removeFileIfExists(hookPath), hookPath), entriesLine('qodercli', updated, settingsPath)]
    }
    case 'qwen': {
      const dir = dirs.qwen(t)
      checkConfigTargets(dir, ['settings.json'])
      const settingsPath = join(dir, 'settings.json')
      const updated = uninstallNested(settingsPath, 'qwen settings', 'qwen settings hooks', hookPath, QWEN_HOOK_EVENTS)
      return [hookLine('qwen', removeFileIfExists(hookPath), hookPath), entriesLine('qwen', updated, settingsPath)]
    }
    case 'cursor': {
      const dir = dirs.cursor(t)
      checkConfigTargets(dir, ['hooks.json'])
      const hooksPath = join(dir, 'hooks.json')
      let updated = false
      if (isFile(hooksPath)) {
        const file = readJson(hooksPath, {})
        const hooks = hooksObjectIfPresent(file, hooksPath, 'cursor hooks file', 'cursor hooks file hooks')
        if (hooks !== null) {
          const command = hookCommand(hookPath, 'session')
          for (const event of ['sessionStart', 'beforeSubmitPrompt', 'beforeShellExecution', 'beforeMCPExecution', 'stop', 'sessionEnd']) {
            updated = removeSimpleCommandHook(hooks, event, command) || updated
          }
        }
        if (updated) writeConfig(hooksPath, pretty(file))
      }
      return [hookLine('cursor', removeFileIfExists(hookPath), hookPath), entriesLine('cursor', updated, hooksPath)]
    }
    case 'mastracode': {
      const dir = dirs.mastracode(t)
      checkConfigTargets(dir, ['hooks.json'])
      const hooksPath = join(dir, 'hooks.json')
      let updated = false
      if (isFile(hooksPath)) {
        const hooks = readJson(hooksPath, {})
        if (!isObject(hooks)) throw new Error(`mastracode hooks file at ${hooksPath} must be a JSON object`)
        for (const [event, action] of [...MASTRACODE_HOOK_EVENTS, ...MASTRACODE_REMOVED_EVENTS]) updated = removeFlatCommandHook(hooks, event, hookCommand(hookPath, action)) || updated
        if (updated) writeConfig(hooksPath, pretty(hooks))
      }
      return [hookLine('mastracode', removeFileIfExists(hookPath), hookPath), entriesLine('mastracode', updated, hooksPath)]
    }
    case 'antigravity_cli': {
      const dir = dirs.antigravity(t)
      checkConfigTargets(dir, ['hooks.json'])
      const hooksPath = join(dir, 'hooks.json')
      let updated = false
      if (isFile(hooksPath)) {
        const hooks = readJson(hooksPath, {})
        if (!isObject(hooks)) throw new Error(`antigravity cli hooks file at ${hooksPath} must be a JSON object`)
        updated = hooks[ANTIGRAVITY_BLOCK] !== undefined
        if (updated) {
          delete hooks[ANTIGRAVITY_BLOCK]
          writeConfig(hooksPath, pretty(hooks))
        }
      }
      return [hookLine('antigravity-cli', removeFileIfExists(hookPath), hookPath), entriesLine('antigravity-cli', updated, hooksPath)]
    }
    case 'grok': {
      const configPath = join(dirname(hookPath), 'herdr.json')
      // herdr owns both files outright, so removal is a straight delete.
      const removedConfig = removeFileIfExists(configPath)
      return [hookLine('grok', removeFileIfExists(hookPath), hookPath), removedConfig ? `removed grok hook config at ${configPath}` : `no grok hook config found at ${configPath}`]
    }
  }
}
