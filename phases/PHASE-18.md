# Phase 18 — agents

**Read `PHASE-14.md` (decisions) and `HERDR-PARITY.md` (the measure) first.**

Phases 15 and 16 left one owner table for this phase: `agent.start` and detection for
3 of herdr's 24 agents, 15 of 17 integration targets refused, no remote manifest feed,
and an agent book that a daemon restart forgot. All four are done here. (The same
table listed `AgentInfo.name` null and `state_labels` empty; a later phase-15 slice
had already filled both.)

## Score

`node scripts/herdr-parity.mjs`: **395/427 → 396/427**. Config keys 174/205 →
**175/205** (`update.manifest_check`). The scoreboard does not measure agent
definitions or integrations, so most of this phase does not move it.

## What was built

| Slice | What | Commit |
|---|---|---|
| 1 | herdr's 24 agents and 22 detection manifests | `721a91b` |
| 2 | Remote agent-detection manifest feed (`update.manifest_check`) | `0dfad98` |
| 3 | The agent book survives a daemon restart | `e02fbad` |
| 4 | herdr's integrations for the other fifteen targets | `5044ad3` |

### 1. Agents (`packages/detect`)

- **The table.** `agents.ts` is herdr's `lookup_agent`, `agent_label` and
  `interactive_agent_executable` (`src/detect/mod.rs` at `e8d7d970`): 24 agents with
  herdr's names, aliases, executables and the package paths that identify a CLI run as
  `node …/cli.js`. `omp` and `mastracode` are `hookOnly`, as in herdr: their state
  comes from their own integration and they bundle no manifest. Muse's versioned
  binary (`muse-bin-<version>`) and letta's interactive-only rule (`letta -p …` is a
  one-shot, not an agent in a pane) are ported.
- **The manifests.** All 22 of herdr's are bundled, unchanged apart from a provenance
  header, replacing the three pinned at `3f2a6e74`. Files are named by manifest id
  (`agy.toml`, `copilot.toml`). Every one parses and compiles under this engine.
- **`agent.start`** accepts all 24 kinds. Codex is ready on herdr's prompt-ready
  signal (`codexPromptReady`: its composer on screen, not still loading) as well as on
  `idle`.

### 2. Remote manifest feed

`detect/src/manifest-update.ts`, ported from herdr's `manifest_update.rs`:

- Fetch the catalog (`index.toml`: `schema_version = 1`, `[[agents]] id, path`) and
  each listed manifest with `curl` under herdr's limits (256 KiB, 5 s connect, 15 s
  total, 2 retries). The catalog is herdr's own,
  `https://herdr.dev/agent-detection/index.toml`;
  `LEAP_CHORUS_AGENT_DETECTION_MANIFEST_CATALOG_URL` (or herdr's `HERDR_…` variable)
  points it elsewhere.
- A manifest is cached under `<data root>/agent-detection/remote/<agent>.toml` only
  when it is for that agent, names a version and an engine this build has, and is
  newer than what is cached. An older version, changed content under an unchanged
  version, an unsafe path and an unknown agent are refused or skipped, in herdr's
  words. The outcome per agent goes to `status.toml`.
- The registry gains herdr's third layer: a local override, then the cached remote
  manifest when it is not older than the bundled one, then bundled.
- **`update.manifest_check`** now does something: the daemon checks at startup and
  every 30 minutes, and a config reload that turns the key on checks at once
  (`daemon/src/background-updates.ts`). Never under a test runner.
- **`herdr server update-agent-manifests`** fetches for real, asks the server to
  reload and prints herdr's status table. `server.agent_manifests` and `agent.explain`
  carry the source in force and the feed's state.

### 3. The agent book survives a restart

What herdr saves per pane with its session (`PaneSnapshot.agent_name`,
`managed_agent_kind`, `agent_session`, `agent_resume`) and per workspace
(`worktree_space`) is saved in the session file as the `herdrAgents` section
(`SessionRuntime.persistedSection`) and read back onto the restored panes. Tokens and
presentation metadata stay unsaved, as herdr's are.

A session and a resume command follow the agent they belong to: both are dropped when
that agent exits or another takes the pane, so a restart has nothing to resume for an
agent the user quit. A session reported by our own hook (`agent.report`) is adopted
under `leap-chorus:<agent>`.

### 4. Integrations

`daemon/src/integration/herdr-targets.ts`, ported from herdr's `src/integration/`:
pi, omp, codex, copilot, devin, droid, kimi, kilo, hermes, qodercli, qwen, cursor,
mastracode, antigravity-cli and grok.

- **The assets are herdr's, unmodified** (`packages/daemon/integrations/herdr/`,
  generated into `herdr-assets.ts`). They report to `$HERDR_SOCKET_PATH` with herdr's
  API, which this daemon answers, so they run here as they are.
- **Each goes where herdr puts it**: the agent's own configuration directory, with the
  same variables relocating it (`CODEX_HOME`, `COPILOT_HOME`, `QWEN_HOME`, …).
- **An agent's settings file is edited the way herdr edits it**: exactly our entries
  are added, in that agent's own hook shape (nested for codex, devin, droid, qodercli
  and qwen; direct for copilot; flat for mastracode; minimal for cursor; a named block
  for antigravity-cli; an owned file for grok; a marked block in kimi's TOML; codex's
  `[features] hooks = true`; hermes's `plugins.enabled` in YAML). Only entries that
  run our hook are removed. A config with several hard links, one that is not a
  regular file, one that does not parse and one of the wrong shape are refused with
  herdr's message and left as they were.
- **`integration status`** prints herdr's line: `target: current (v10) (path)`,
  `outdated (v3 < v10)`, `needs repair`, `not installed`, for all 17 targets.
- claude and opencode keep this project's installer: hooks under the data root that
  speak our protocol.

## Verification

- `pnpm build` clean; `npx vitest run`: **99 files, 1,733 tests**. The count rose by 38
  because `bundled.test.ts` runs per manifest; no test was added. One existing
  expectation was adjusted (hook-only agents bundle no manifest).
- **Real-daemon checks**: `node packages/client/scripts/verify-phase18.mjs [prefix]`
  starts a built daemon with a temporary HOME and data root per check, drives it
  through herdr's CLI and writes what it saw to `phases/verify-18/<name>.txt`.
  **10 checks, all pass.** Variables that relocate an agent's directory are dropped
  from every daemon the driver starts, so a check cannot reach a real agent's settings.

| Check | What it shows |
|---|---|
| `18-1-agents-detected` | processes named `droid`, `gemini`, `kiro-cli` are detected as herdr's droid, gemini, kiro; 22 manifests load |
| `18-1-agent-start-kinds` | `agent start` refuses an unknown kind and starts `amp` |
| `18-2-update-agent-manifests` | against a local feed: a newer codex manifest becomes the active one, a claude manifest needing engine 99 is refused with the reason, an unknown agent is skipped, a second run reports `current` |
| `18-2-update-fails-cleanly` | an unreachable catalog exits 1 with herdr's message; bundled manifests stay |
| `18-2-background-check` | key unset: no request; turned on by a reload: checked at once; on at startup: checked at startup |
| `18-3-book-survives-restart` | a reported session, resume command and two workspaces' worktree membership are in the session file and back after a restart |
| `18-3-session-ends-with-agent` | an agent that exits takes its session with it |
| `18-4-integrations-install` | all fifteen install beside a user's own entries, report `current`, reinstall without changing a byte, and uninstall leaving the user's entries |
| `18-4-integrations-refusals` | an agent that is not installed, a config that does not parse, one of the wrong shape, one with a second hard link and one that is not a file are refused and nothing is overwritten |
| `18-4-herdr-hook-reports` | herdr's unmodified codex hook, run the way codex runs it, reports its session to this daemon |

- herdr's own test cases for the three text editors (`update_hermes_enabled_plugin`,
  `build_codex_config_with_hooks`, kimi's block) were run against the port from a
  scratch script: 133 comparisons, all equal. The script is not in the repository.

## Divergences (named)

| Divergence | Why |
|---|---|
| **`[update] manifest_check` and `version_check` default to off; herdr's default is on.** | Each is a recurring network request the user did not make, and this one goes to herdr.dev from a product that is not herdr. A fetched rule also runs under JavaScript's backtracking regex engine in the process that owns every PTY, where herdr's engine is linear time. One line in `DEFAULT_CONFIG` restores herdr's default. |
| claude and opencode use our installer, not herdr's assets. | Existing installs and tests; our claude hook also carries the file activity the native viewer follows. |
| herdr's experimental `letta` integration is not ported. | It is CLI-only and outside herdr's own `IntegrationTarget`. |
| Only codex's hook was run end to end. The other fourteen assets are herdr's files, unmodified, and were installed and uninstalled but not executed. | Those agents are not installed on this machine. |
| The variables that relocate an agent's directory are read from the daemon's environment. | herdr installs in the CLI process; here `integration.install` is the server's. |
| A failed install can leave the hook file written, and `integration status` then says `current`. | herdr's order: assets first, then the config. Kept. |
| Config files are replaced through a temporary file and a rename that keeps the file's mode. | herdr's per-platform writer (ACLs, in-place writes) is not ported. |
| hermes is recognised by process name; herdr's capture of its Python installer command is not ported. | Windows-leaning and brittle; the name covers a normal install. |
| A restored agent name is not kept. | herdr restores a name only with the managed launch that resumes the agent, which is phase 19. |
| The feed needs `curl` on `PATH`. | As herdr's does. |

## Phase 18 complete

herdr's 24 agents are detected and can be started, all 17 integration targets install,
the remote manifest feed works when asked for, and what herdr saves about agents is
saved here.

Still parsed only, and who owns each: `session.resume_agents_on_restore`,
`session.startup_per_agent_delay_ms` and `experimental.pane_history` (phase 19);
`update.version_check` (phase 21); the rows with no owner listed in `PHASE-16.md`.
