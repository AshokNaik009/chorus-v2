# Phase 16 — herdr's config keys and keymap

**Read `PHASE-14.md` (decisions) and `HERDR-PARITY.md` (the measure) first.**

Two agents share this phase: config keys (this first section) and the keymap (the
second section). `keys.*` rows in `HERDR-PARITY.md`, `keys.preset` and herdr's
`[[keys.command]]` custom commands (which feed `command.invoke`) belong to the keymap
section.

## Config keys

### The shape

- **One schema.** `packages/core/src/config.ts` declares every key once in `FIELDS`:
  `f('<herdr key>', <type>, <path into Config>, { aliases, parsed, apply })`, one per
  line. Validation, defaults, aliases and the parity count all read that one list.
- **herdr names, our names as aliases.** Every herdr key loads under its herdr name.
  Our older kebab-case keys still load (PHASE-14 decision 2): where one means the same
  thing as a herdr key it is an alias of it (`general.shell` → `terminal.default_shell`,
  `ui.sidebar-width` → `ui.sidebar_width`, `general.mouse` → `ui.mouse_capture`,
  `sound.done-path` → `ui.sound.done_path`, `sound.blocked-path` →
  `ui.sound.request_path`, `advanced.scrollback_lines` →
  `advanced.scrollback_limit_bytes`); where it has no herdr counterpart it stays a
  herdr-ts key (listed under "herdr-ts only" in the scoreboard).
- **Location.** `configSearchPaths` (`packages/config-loader/src/loader.ts`) tries, in
  order: `$LEAP_CHORUS_CONFIG`, `$HERDR_CONFIG_PATH`, our XDG / `~/.config` file, the
  data dir, then herdr's `$XDG_CONFIG_HOME/herdr/config.toml` / `~/.config/herdr/config.toml`.
  Ours comes first, so an existing herdr-ts config keeps winning; a herdr user with no
  herdr-ts config gets their herdr file.
- **Diagnostics in herdr's words.** "unknown config key X; ignoring key", "unknown
  config section [X]; ignoring section" (`[toast]` adds "did you mean [ui.toast]?"),
  unknown theme names, `sidebar_min_width` > `sidebar_max_width`, zero headless size,
  `window_title` parse errors, missing or unreadable sound files (relative paths resolve
  against the config file's directory, as herdr's).
- **Parsed only.** A key for a feature herdr-ts does not have yet is parsed and
  validated now and marked `parsed: '<reason>'` (the phase that brings it, where there
  is one). The parity script reports these as *parsed* and does not count them as done.

### Done: what each key does

| Keys | Effect, and where |
|---|---|
| `theme.name` (+ herdr's aliases, 5 new themes: kanagawa, kanagawa-lotus, rose-pine, rose-pine-dawn, vesper), `theme.auto_switch`, `theme.dark_name`, `theme.light_name`, `theme.custom[.light|.dark].{accent,panel_bg,sidebar_bg,active_row_bg,surface0,overlay0,text,subtext0,green,yellow,red}`, `ui.accent` | `core/themes.ts` `resolveConfigTheme`, herdr's order: named theme → custom tokens → legacy `ui.accent` → light/dark custom when auto-switching. The outer terminal's appearance is probed at startup (`CSI ?996n` and OSC 11, `tui/screen.ts`) when `auto_switch` is on; unknown counts as dark, as herdr. Tokens map onto our palette roles (`TOKEN_ROLES`). |
| `terminal.default_shell`, `terminal.shell_mode`, `terminal.new_cwd` | Daemon runtime (`runtime.ts` `applySettings`, `socket.ts`): login shells (`-l`) for `login`, or `auto` on macOS; new workspaces/tabs/splits start in `home`, `current` (daemon cwd), a path (`~` expanded), or follow the focused pane. Applied live on reload. |
| `server.headless_cols`, `server.headless_rows` | Size of panes spawned with no client attached, and the herdr API's layout viewport when there is no terminal to measure (`herdr-api/layout.ts`). Zero falls back to 120x40 with herdr's warning. |
| `advanced.scrollback_limit_bytes` | Converted to rows (bytes / (8 × headless cols)) for xterm's scrollback. |
| `worktrees.directory` | `socket.ts` `worktreeDirectory()`, herdr's `expand_tilde_absolute_path`; read per call, so a reload applies to the next worktree. Closes the phase 15 divergence. |
| `update.channel` | Already read by `herdr channel` (phase 15). |
| `ui.sidebar_width`, `sidebar_min_width`, `sidebar_max_width`, `sidebar_start_collapsed`, `sidebar_collapsed_mode` | Workspace-strip width clamp; launch collapsed to the rail (`compact`) or hidden. New command `client.collapse-sidebar` is herdr's `toggle_sidebar` (collapse to the configured mode / expand). |
| `ui.mouse_capture`, `ui.mouse_scroll_lines` | Mouse capture (alias of `general.mouse`); lines per wheel notch (`general.scroll-step`, when set, still wins). |
| `ui.host_cursor` | `drawn` paints the cursor into its cell and hides the terminal's; `auto` does so only under WSL. |
| `ui.redraw_on_focus_gained` | Focus reporting (mode 1004) is now on; a focus-in forces a full repaint. |
| `ui.confirm_close`, `ui.prompt_new_tab_name`, `ui.prompt_new_workspace_name` | Workspace close asks first (or not); `tab.create` from a key now opens the name prompt; a new `new-workspace` prompt. |
| `ui.pane_borders`, `ui.show_agent_labels_on_pane_borders` | `auto` frames panes only when a tab shows more than one, `always` frames a lone pane too, `off` never; our `ui.pane-borders` keeps choosing glyphs. Unnamed agent panes titled by the agent. |
| `ui.hide_tab_bar_when_single_tab`, `ui.tab_bar_position`, `ui.tab_bar_right`, `ui.tab_bar_right_separator` | Tab row hidden with one tab; above or below the panes; right-side segments `zoom` (ZOOM while zoomed), `hostname`, `datetime` (strftime subset, refreshed each second), `text`, `command` (shell, every `interval_seconds`, killed after `timeout_seconds`, last sanitized line) — `client/src/herdr-ui.ts`. |
| `ui.window_title` | OSC 2 from the template (`{hostname}`, `{workspace}`, `{tab}`, `{pane}`, `{terminal_title}`, `{{`/`}}`), sent when it changes; a `client.window_title.set` title holds until cleared, and clearing restores the template (closes the phase 15 divergence). Empty leaves the terminal's title alone. |
| `ui.agent_panel_sort` | `priority` orders the sidebar's agents card blocked → done → working → idle. |
| `ui.status_indicators` | herdr's `dots` (default) and `symbols` glyph sets. |
| `ui.toast.delivery`, `ui.toast.delay_seconds`, `ui.toast.enabled` (legacy) | Agent "needs attention" / "finished" notifications with herdr's text and context (`workspace · n · tab`), after the delay, re-checked at delivery: `herdr` in-app for a pane in another tab (status line until phase 17's toast surface), `terminal` as OSC 9 / OSC 99 (tmux-wrapped), `system` via terminal-notifier / osascript / notify-send. `off` (the default) sends none. `notification.show` answers `disabled` when delivery is `off`. |
| `ui.sound.enabled`, `ui.sound.path`, `ui.sound.done_path`, `ui.sound.request_path`, `ui.sound.agents.*` (22 agents) | Sounds gated by `enabled` and per-agent `off`; `path` is the fallback file for both kinds; finished-turn sounds are skipped when the user is watching that tab. |
| `experimental.allow_nested` | Launching the TUI inside one of its own panes (`HERDR_ENV=1`) exits 1 with herdr's message unless allowed. |
| `experimental.reveal_hidden_cursor_for_cjk_ime`, `cjk_ime_agents`, `cjk_ime_cursor_shape` | The focused agent pane's hidden cursor is shown at its anchor (top-left when none) with the chosen DECSCUSR shape, filtered by agent as herdr. |

**`server.reload_config`** now answers herdr's statuses (`applied`, `partial`,
`failed`). A file that cannot be read or parsed keeps the current config (herdr's
"keeping current config") instead of falling back to defaults; spawn-time keys
(`[terminal]`, `[server]`, scrollback) are handed to the runtime on every reload and
`config.set`. Client-side keys apply live through `config.changed`, except
`sidebar_start_collapsed`, which herdr also reads at launch only.

### Parsed only (counted, not done)

| Keys | Why |
|---|---|
| `onboarding` | no first-run onboarding flow |
| `theme.custom[.light|.dark].{selection_bg,surface1,surface_dim,overlay1,mauve,blue,teal,peach}` (24) | no herdr-ts surface draws with these tokens |
| `update.version_check` | phase 21 |
| `update.manifest_check` | phase 18 |
| `ui.copy_on_select`, `ui.toast.clipboard.enabled`, `ui.toast.clipboard.position` | phase 17 (no mouse text selection) |
| `ui.pane_scrollbars`, `ui.toast.herdr.position` | phase 17 (no scrollbars, no toast surface) |
| `ui.sidebar.agents.*`, `ui.sidebar.spaces.*` (5) | phase 17 (sidebar rows are not token-composed) |
| `ui.pane_outer_borders`, `ui.pane_gaps` | herdr-ts panes are separate frames; outer borders only gate `pane_borders = "always"` on a lone pane |
| `ui.right_click_passthrough_modifier` | no pane right-click menu; right-click already reaches pane apps |
| `session.resume_agents_on_restore`, `session.startup_per_agent_delay_ms`, `experimental.pane_history` | phase 19 |
| `experimental.switch_ascii_input_source_in_prefix` | needs the macOS input-source API |

Excluded (6): `server.allow_unelevated_clients` (Windows), `terminal.kitty_graphics`,
`experimental.kitty_graphics`, `remote.manage_ssh_config`, `ui.mobile_width_threshold`,
`keys.remote_image_paste`.

### Verification

- `npx tsc -b` clean; `pnpm test` (counts below).
- Tests updated minimally where behaviour changed on purpose: `core/src/config.test.ts`
  (herdr's unknown-section wording), `client/src/chrome.test.ts` (7 glyphs: `symbols`
  set, working `◐`, blocked `×`), `client/test/chrome.test.ts` (prefix `c` now opens
  herdr's new-tab name prompt; the test presses Enter). No tests added.
- Scratch: a herdr-style `config.toml` (theme, `[theme.custom]`, `[terminal]`, sidebar
  min > max, `status_indicators`, a broken `window_title`, `tab_bar_right`,
  `[ui.toast]`, a stray `[toast]`, a missing sound file, `[ui.sound.agents]`, zero
  headless size, `worktrees.directory`, an unknown key) loaded through
  `config-loader` with temp paths: every value landed, and each diagnostic was herdr's
  wording.
- Verified in the app: TUI in a PTY (110x30) with temp HOME and data root and a
  herdr-named config. `shell_mode = "login"` + `default_shell = "/bin/bash"` gave a
  login bash (`shopt -q login_shell` true); `new_cwd = "~/proj"` put the first pane and
  a `tab create` pane in `$HOME/proj`; `window_title = "T:{workspace}/{tab}"` emitted
  OSC 2 `T:workspace 1/1`; `tab_bar_right` drew `HELLO | CMDOUT` (text + command);
  focus reporting (1004) enabled. `server reload-config` answered `partial` with the
  enum diagnostic for a bad `ui.toast.delivery`, then `failed` with "…; keeping current
  config" for a TOML syntax error.

### Divergences (named)

| Divergence | Why |
|---|---|
| Per-key fallback at startup: a bad key falls back alone, with a problem reported. herdr drops the whole file (startup) or keeps the whole section (reload). | Our existing behaviour and tests; strictly more forgiving. |
| Defaults kept where ours differ: `theme.name` empty (our own palette), `ui.sidebar_width` 30. | Existing users' layout. |
| `ui.pane_borders` defaults to `always` (herdr: `auto`, a lone pane unframed). | Split/close buttons live on the frame; a lone pane has always been framed here, and the whole TUI test harness waits for that frame. `auto` works when set. |
| `ui.status_indicators` defaults to `symbols` (herdr: `dots`). | herdr colours dots by state; our sidebar colours the dot by workspace hue, so the shape must carry the state. `dots` works when set. |
| Sound files: herdr accepts only `.mp3`; we accept anything the player plays. | Existing `.wav` configs. |
| `advanced.scrollback_limit_bytes` is a row count derived at 8 bytes/cell × headless width. | xterm bounds scrollback in rows. |
| Unknown outer focus does not suppress notifications or the finished sound; herdr treats unknown as focused. Sounds are not delayed by `delay_seconds` (only notifications are). | Keeps the bell when the terminal never reports focus. |
| `agent_panel_sort = "priority"` ties keep workspace order (herdr: most recent state change); our `done` stands for herdr's unseen idle. | The wire snapshot has no change sequence. |
| `herdr` delivery shows on the status line, not a positioned toast. | Toast surface is phase 17. |
| herdr's config file is read only when no herdr-ts config exists. | Ours wins so existing setups are unchanged. |

### Score

Config keys 5/205 → **100/205** (6 excluded, 44 parsed only). Of the 100, 99 are
non-keybinding keys (of 143 in scope); `keys.prefix` is the one keybinding row counted,
and the other 61 `keys.*` rows are the keymap section's. All surfaces: 226/427 →
**321/427**.

Test suite: `npx vitest run` 99 files, 1695 tests passed. One earlier `pnpm test` run
exited non-zero with no failure printed (no test reported failing); the direct rerun
was green.

## Keymap

*Stub for the second phase 16 agent: `keys.*` entries, `keys.preset`, and
`[[keys.command]]` custom commands feeding `command.invoke`.*
